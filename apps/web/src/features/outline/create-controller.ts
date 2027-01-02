/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：持有大纲创建的冻结身份、表单与未知结果，成功后只刷新项目权威树。
 */

import { requestTimeout } from "../../api/request-timeout.ts";
import {
  createUuidV7,
  OutlineCreateRequestSchema,
  OutlineNodeResourceSchema,
  UuidSchema,
  type OutlineNodeResource,
  type ParsedOutlineCreateRequest
} from "@narrative-maestro/shared";
import type { QueryClient } from "@tanstack/react-query";

import { ApiError, type OperationIdentity } from "../../api/client.ts";
import {
  classifyIdempotentWriteFailure,
  parseFormJsonObject,
  WriteDispatch
} from "../../api/operation-utils.ts";
import { projectCreateOwners } from "../../api/project-create-owner.ts";
import { createIdempotencyKey, type IdempotencyKey } from "../../api/idempotency.ts";
import { invalidateOutlineTree } from "../../api/query-cache.ts";
import {
  isRetiredSessionQueryClient,
  subscribeSessionQueryClientRetirement
} from "../../api/session-query-client.ts";
import { submitOutlineCreate } from "./create-api.ts";
import {
  equalOutlineJson,
  freezeOutlineJson,
  waitForOutlineOperation,
  waitForWriteOperation
} from "./operation-utils.ts";
import { cachedOutlineTree, findOutlineTreeNode, refreshOutlineTree } from "./tree-refresh.ts";

export interface OutlineCreateForm {
  readonly parent_id: string | null;
  readonly node_type: string;
  readonly title: string;
  readonly body: string;
  readonly order_index: string;
  readonly metadata: string;
}

export interface FrozenOutlineCreateOperation {
  readonly projectId: string;
  readonly body: ParsedOutlineCreateRequest;
  readonly identity: Readonly<{ idempotencyKey: IdempotencyKey; traceId: string }>;
}

export class OutlineCreateInputError extends Error {
  override readonly name = "OutlineCreateInputError";
}

export class OutlineCreateControllerError extends Error {
  override readonly name = "OutlineCreateControllerError";
}

type FailureBaseline = Readonly<{ operation: FrozenOutlineCreateOperation; error: unknown }>;
export type OutlineCreateState =
  | Readonly<{
      kind: "editing";
      form: OutlineCreateForm;
      error: unknown;
      baseline: FailureBaseline | null;
      refreshError?: unknown;
    }>
  | Readonly<{ kind: "submitting"; form: OutlineCreateForm; operation: FrozenOutlineCreateOperation }>
  | Readonly<{
      kind: "settlement_pending";
      form: OutlineCreateForm;
      operation: FrozenOutlineCreateOperation;
      error: unknown;
    }>
  | Readonly<{
      kind: "succeeded";
      form: OutlineCreateForm;
      operation: FrozenOutlineCreateOperation;
      node: OutlineNodeResource;
      refreshError: unknown;
    }>;

export interface OutlineCreateController {
  readonly getSnapshot: () => OutlineCreateState;
  readonly getHandoff: () => OutlineCreateState | undefined;
  readonly confirmRefresh: (operation: FrozenOutlineCreateOperation) => void;
  readonly subscribe: (listener: () => void) => () => void;
  readonly setForm: (form: OutlineCreateForm) => void;
  readonly submit: () => Promise<OutlineNodeResource | undefined>;
  readonly continueCreate: () => Promise<OutlineNodeResource | undefined>;
  readonly startNew: (parentId: string | null) => void;
  readonly dispose: () => void;
}

export interface OutlineCreateDependencies {
  readonly execute?: (
    projectId: string,
    body: ParsedOutlineCreateRequest,
    identity: OperationIdentity,
    assertActive: () => void
  ) => Promise<OutlineNodeResource>;
  readonly createKey?: () => IdempotencyKey;
  readonly createTraceId?: () => string;
  readonly refresh?: (queryClient: QueryClient, projectId: string, signal: AbortSignal) => Promise<void>;
}

export function emptyOutlineCreateForm(parentId: string | null = null): OutlineCreateForm {
  return Object.freeze({
    parent_id: parentId,
    node_type: "act",
    title: "",
    body: "",
    order_index: "",
    metadata: "{}"
  });
}

/** shared schema 负责正文和 JSON 的最终语义；只在此解释表单的文本字段。 */
export function outlineCreateBodyFromForm(form: OutlineCreateForm): ParsedOutlineCreateRequest {
  const metadata = parseFormJsonObject(form.metadata, "段落补充说明", OutlineCreateInputError);
  const rawOrder = form.order_index.trim();
  if (rawOrder !== "" && (!/^\d+$/u.test(rawOrder) || Number(rawOrder) > 1_000_000)) {
    throw new OutlineCreateInputError("排列顺序请填写 0 到 1000000 之间的整数。");
  }
  const result = OutlineCreateRequestSchema.safeParse({
    parent_id: form.parent_id,
    node_type: form.node_type,
    title: form.title,
    body: form.body,
    metadata,
    ...(rawOrder === "" ? {} : { order_index: Number(rawOrder) })
  });
  if (!result.success)
    throw new OutlineCreateInputError("请检查标题和内容。标题最多 120 个字，正文最多 2 万个字。");
  freezeOutlineJson(result.data.metadata);
  return Object.freeze(result.data);
}

function equalBody(left: ParsedOutlineCreateRequest, right: ParsedOutlineCreateRequest): boolean {
  return (
    (left.parent_id?.toLowerCase() ?? null) === (right.parent_id?.toLowerCase() ?? null) &&
    left.node_type === right.node_type &&
    left.title === right.title &&
    left.body === right.body &&
    left.order_index === right.order_index &&
    equalOutlineJson(left.metadata, right.metadata)
  );
}

export const OUTLINE_CREATE_REFRESH_TIMEOUT_MS = 30_000;

export function createOutlineCreateController(
  projectId: string,
  queryClient: QueryClient,
  dependencies: OutlineCreateDependencies = {},
  restored?: OutlineCreateState
): OutlineCreateController {
  if (!UuidSchema.safeParse(projectId).success || projectId !== projectId.toLowerCase()) {
    throw new OutlineCreateControllerError("项目 ID 必须是 lowercase canonical UUID");
  }
  const execute = dependencies.execute ?? submitOutlineCreate;
  const createKey = dependencies.createKey ?? (() => createIdempotencyKey("outline.create"));
  const createTraceId = dependencies.createTraceId ?? createUuidV7;
  const refresh = dependencies.refresh ?? refreshOutlineTree;
  let state: OutlineCreateState =
    restored ??
    Object.freeze({
      kind: "editing",
      form: emptyOutlineCreateForm(),
      error: null,
      baseline: null
    });
  let retired = false;
  let disposed = false;
  const listeners = new Set<() => void>();
  interface Attempt {
    dispatch: WriteDispatch;
    editing: Extract<OutlineCreateState, { kind: "editing" }> | null;
    operation: FrozenOutlineCreateOperation;
    abort: AbortController;
    promise: Promise<OutlineNodeResource | undefined>;
    confirmed?: OutlineNodeResource;
    rejected?: boolean;
  }
  let active: Attempt | null = null;

  function publish(next: OutlineCreateState): void {
    state = Object.freeze(next);
    for (const listener of [...listeners]) listener();
  }
  function ensureActive(): void {
    if (retired || isRetiredSessionQueryClient(queryClient)) {
      throw new OutlineCreateControllerError("大纲创建控制器已退休");
    }
  }
  function orderConflictResolved({ operation, error }: FailureBaseline): boolean {
    if (!(error instanceof ApiError) || error.errorCode !== "outline.order_conflict") return false;
    const { order_index, parent_id } = operation.body;
    const tree = cachedOutlineTree(queryClient, projectId);
    if (tree === undefined) return false;
    const siblings = parent_id == null ? tree.nodes : findOutlineTreeNode(tree, parent_id)?.children;
    if (siblings === undefined) return false;
    if (order_index !== undefined) return siblings.every((node) => node.order_index !== order_index);
    // 权威树已按同级序号升序校验。留空时服务端只追加到末尾，不会使用中间空位。
    const last = siblings.at(-1);
    return (
      last === undefined ||
      OutlineNodeResourceSchema.shape.order_index.safeParse(last.order_index + 1).success
    );
  }
  function run(
    operation: FrozenOutlineCreateOperation,
    form: OutlineCreateForm
  ): Promise<OutlineNodeResource | undefined> {
    if (active !== null) return active.promise;
    ensureActive();
    const wasPending = state.kind === "settlement_pending";
    const abort = new AbortController();
    let settle: ((value: OutlineNodeResource | undefined) => void) | undefined;
    const promise = new Promise<OutlineNodeResource | undefined>((resolve) => {
      settle = resolve;
    });
    const current: Attempt = {
      operation,
      abort,
      promise,
      dispatch: new WriteDispatch(),
      editing: state.kind === "editing" ? state : null
    };
    active = current;
    publish({ kind: "submitting", form, operation });
    const valid = (): boolean =>
      active === current && !retired && !isRetiredSessionQueryClient(queryClient) && !abort.signal.aborted;
    const assertActive = (): void => {
      if (!valid()) throw new DOMException("大纲创建已停止等待", "AbortError");
    };
    const refreshWithDeadline = async (read: typeof refresh): Promise<unknown> => {
      const deadline = new AbortController();
      const timer = setTimeout(() => {
        deadline.abort(requestTimeout(new Error("大纲树刷新超时")));
      }, OUTLINE_CREATE_REFRESH_TIMEOUT_MS);
      const signal = AbortSignal.any([abort.signal, deadline.signal]);
      try {
        await waitForOutlineOperation(read(queryClient, projectId, signal), signal);
        return null;
      } catch (error: unknown) {
        return error;
      } finally {
        clearTimeout(timer);
      }
    };
    const task = async (): Promise<OutlineNodeResource | undefined> => {
      let node: OutlineNodeResource;
      try {
        assertActive();
        node = await waitForWriteOperation(
          (signal, assertWriteActive) =>
            execute(
              projectId,
              operation.body,
              {
                ...operation.identity,
                signal
              },
              assertWriteActive
            ),
          abort.signal,
          assertActive,
          current.dispatch
        );
      } catch (error: unknown) {
        if (!valid()) return undefined;
        const failure = classifyIdempotentWriteFailure(
          error,
          wasPending,
          ["project.not_found", "outline.not_found", "outline.order_conflict"],
          current.dispatch
        );
        let refreshError: unknown = null;
        if (
          failure === "settled" &&
          error instanceof ApiError &&
          (error.errorCode === "outline.order_conflict" ||
            (error.errorCode === "outline.not_found" && operation.body.parent_id != null))
        ) {
          // 父节点或同级位置已变化，替换旧读取，只有之后的权威树可以批准下一条命令。
          current.rejected = true;
          refreshError = await refreshWithDeadline(invalidateOutlineTree);
          if (!valid()) return undefined;
        }
        // 发布终态前释放旧 attempt，使订阅通知内的用户动作可以建立自己的新 attempt。
        active = null;
        if (failure !== "unknown") {
          publish({
            kind: "editing",
            form,
            error,
            refreshError,
            baseline:
              failure === "settled"
                ? Object.freeze({ operation, error })
                : (current.editing?.baseline ?? null)
          });
        } else publish({ kind: "settlement_pending", form, operation, error });
        return undefined;
      }
      if (!valid()) return undefined;
      current.confirmed = node;
      const refreshError = await refreshWithDeadline(refresh);
      if (!valid()) return undefined;
      active = null;
      publish({ kind: "succeeded", form, operation, node, refreshError });
      return node;
    };
    void task().then(
      (value) => {
        if (active === current) active = null;
        settle?.(value);
      },
      () => {
        if (active === current) active = null;
        settle?.(undefined);
      }
    );
    return promise;
  }
  const unsubscribeRetirement = subscribeSessionQueryClientRetirement(queryClient, () => {
    retired = true;
    active?.abort.abort();
  });

  return {
    getSnapshot: () => state,
    getHandoff() {
      if (state.kind === "settlement_pending" || (state.kind === "succeeded" && state.refreshError !== null))
        return state;
      if (state.kind !== "submitting" || active?.rejected) return undefined;
      const node = active?.confirmed;
      if (node) return { ...state, kind: "succeeded", node, refreshError: new Error("大纲目录读取已中断") };
      if (active?.editing && !active.dispatch.mayHaveWritten) return active.editing;
      return { ...state, kind: "settlement_pending", error: null };
    },
    confirmRefresh(operation) {
      if (retired || (state.kind !== "succeeded" && state.kind !== "editing")) return;
      const pending = state.kind === "succeeded" ? state.operation : state.baseline?.operation;
      if (pending === operation && state.refreshError != null) publish({ ...state, refreshError: null });
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    setForm(form) {
      ensureActive();
      if (state.kind !== "editing") throw new OutlineCreateControllerError("未结算的创建表单必须冻结");
      publish({ ...state, form: Object.freeze({ ...form }), error: null });
    },
    submit() {
      ensureActive();
      if (active !== null) return active.promise;
      if (state.kind !== "editing") return Promise.resolve(undefined);
      const form = state.form;
      let body: ParsedOutlineCreateRequest;
      try {
        body = outlineCreateBodyFromForm(form);
      } catch (error: unknown) {
        publish({ ...state, error });
        return Promise.resolve(undefined);
      }
      if (
        state.baseline !== null &&
        equalBody(body, state.baseline.operation.body) &&
        !orderConflictResolved(state.baseline)
      ) {
        publish({ ...state, error: state.baseline.error });
        return Promise.resolve(undefined);
      }
      const operation = Object.freeze({
        projectId,
        body,
        identity: Object.freeze({ idempotencyKey: createKey(), traceId: createTraceId() })
      });
      return run(operation, form);
    },
    continueCreate() {
      ensureActive();
      if (active !== null) return active.promise;
      return state.kind === "settlement_pending"
        ? run(state.operation, state.form)
        : Promise.resolve(undefined);
    },
    startNew(parentId) {
      ensureActive();
      if (state.kind !== "succeeded") throw new OutlineCreateControllerError("只有已确认成功后才能开始新建");
      publish({ kind: "editing", form: emptyOutlineCreateForm(parentId), error: null, baseline: null });
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      retired = true;
      unsubscribeRetirement();
      active?.abort.abort();
      listeners.clear();
    }
  };
}

export const acquireOutlineCreateOwner = projectCreateOwners(
  (projectId, client, restored?: OutlineCreateState) =>
    createOutlineCreateController(projectId, client, {}, restored)
);
