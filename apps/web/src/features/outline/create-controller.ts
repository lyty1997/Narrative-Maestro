/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：持有大纲创建的冻结身份、表单与未知结果，成功后只刷新项目权威树。
 */

import {
  createUuidV7,
  OutlineCreateRequestSchema,
  UuidSchema,
  type OutlineNodeResource,
  type ParsedOutlineCreateRequest
} from "@narrative-maestro/shared";
import type { QueryClient } from "@tanstack/react-query";

import { ApiClientContractError, ApiError, type OperationIdentity } from "../../api/client.ts";
import { createIdempotencyKey, type IdempotencyKey } from "../../api/idempotency.ts";
import { invalidateOutlineTree } from "../../api/query-cache.ts";
import {
  isRetiredSessionQueryClient,
  subscribeSessionQueryClientRetirement
} from "../../api/session-query-client.ts";
import { submitOutlineCreate } from "./create-api.ts";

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
  | Readonly<{ kind: "editing"; form: OutlineCreateForm; error: unknown; baseline: FailureBaseline | null }>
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

function freezeJson(value: unknown): void {
  if (typeof value !== "object" || value === null) return;
  for (const child of Object.values(value)) freezeJson(child);
  Object.freeze(value);
}

/** shared schema 负责正文和 JSON 的最终语义；只在此解释表单的文本字段。 */
export function outlineCreateBodyFromForm(form: OutlineCreateForm): ParsedOutlineCreateRequest {
  let metadata: unknown;
  try {
    metadata = JSON.parse(form.metadata);
  } catch {
    throw new OutlineCreateInputError("metadata 必须是有效的 JSON object。");
  }
  const rawOrder = form.order_index.trim();
  if (rawOrder !== "" && !/^\d+$/u.test(rawOrder)) {
    throw new OutlineCreateInputError("排序值必须是非负整数。");
  }
  const result = OutlineCreateRequestSchema.safeParse({
    parent_id: form.parent_id,
    node_type: form.node_type,
    title: form.title,
    body: form.body,
    metadata,
    ...(rawOrder === "" ? {} : { order_index: Number(rawOrder) })
  });
  if (!result.success) throw new OutlineCreateInputError("大纲创建表单未通过校验。");
  freezeJson(result.data.metadata);
  return Object.freeze(result.data);
}

function equalJson(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (typeof left !== "object" || left === null || typeof right !== "object" || right === null) return false;
  if (Array.isArray(left) || Array.isArray(right)) {
    return (
      Array.isArray(left) &&
      Array.isArray(right) &&
      left.length === right.length &&
      left.every((item, index) => equalJson(item, right[index]))
    );
  }
  const leftKeys = Object.keys(left).sort();
  const rightKeys = Object.keys(right).sort();
  return (
    leftKeys.length === rightKeys.length &&
    leftKeys.every(
      (key, index) => key === rightKeys[index] && equalJson(Reflect.get(left, key), Reflect.get(right, key))
    )
  );
}

function equalBody(left: ParsedOutlineCreateRequest, right: ParsedOutlineCreateRequest): boolean {
  return (
    (left.parent_id?.toLowerCase() ?? null) === (right.parent_id?.toLowerCase() ?? null) &&
    left.node_type === right.node_type &&
    left.title === right.title &&
    left.body === right.body &&
    left.order_index === right.order_index &&
    equalJson(left.metadata, right.metadata)
  );
}

const POST_RESPONSE_FAILURES = new Set([
  "unexpected_content_type",
  "malformed_json",
  "malformed_success_envelope",
  "malformed_error_envelope"
]);

export const OUTLINE_CREATE_REFRESH_TIMEOUT_MS = 30_000;

function isKnownFailure(error: unknown): boolean {
  if (error instanceof ApiError) {
    return error.httpStatus < 500 && error.errorCode !== "request.idempotency_in_progress";
  }
  return error instanceof ApiClientContractError && !POST_RESPONSE_FAILURES.has(error.reason);
}

function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const cancel = (): void => {
      signal.removeEventListener("abort", cancel);
      reject(
        signal.reason instanceof Error ? signal.reason : new DOMException("大纲创建已停止等待", "AbortError")
      );
    };
    void promise.then(
      (value) => {
        signal.removeEventListener("abort", cancel);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", cancel);
        reject(error instanceof Error ? error : new Error("大纲创建请求失败", { cause: error }));
      }
    );
    if (signal.aborted) cancel();
    else signal.addEventListener("abort", cancel, { once: true });
  });
}

export function createOutlineCreateController(
  projectId: string,
  queryClient: QueryClient,
  dependencies: OutlineCreateDependencies = {}
): OutlineCreateController {
  if (!UuidSchema.safeParse(projectId).success || projectId !== projectId.toLowerCase()) {
    throw new OutlineCreateControllerError("项目 ID 必须是 lowercase canonical UUID");
  }
  const execute = dependencies.execute ?? submitOutlineCreate;
  const createKey = dependencies.createKey ?? (() => createIdempotencyKey("outline.create"));
  const createTraceId = dependencies.createTraceId ?? createUuidV7;
  const refresh = dependencies.refresh ?? invalidateOutlineTree;
  let state: OutlineCreateState = Object.freeze({
    kind: "editing",
    form: emptyOutlineCreateForm(),
    error: null,
    baseline: null
  });
  let retired = false;
  let disposed = false;
  const listeners = new Set<() => void>();
  let active: {
    operation: FrozenOutlineCreateOperation;
    abort: AbortController;
    promise: Promise<OutlineNodeResource | undefined>;
  } | null = null;

  function publish(next: OutlineCreateState): void {
    state = Object.freeze(next);
    for (const listener of [...listeners]) listener();
  }
  function ensureActive(): void {
    if (retired || isRetiredSessionQueryClient(queryClient)) {
      throw new OutlineCreateControllerError("大纲创建控制器已退休");
    }
  }
  function run(
    operation: FrozenOutlineCreateOperation,
    form: OutlineCreateForm
  ): Promise<OutlineNodeResource | undefined> {
    if (active !== null) return active.promise;
    ensureActive();
    const abort = new AbortController();
    let settle: ((value: OutlineNodeResource | undefined) => void) | undefined;
    const promise = new Promise<OutlineNodeResource | undefined>((resolve) => {
      settle = resolve;
    });
    const current = { operation, abort, promise };
    active = current;
    publish({ kind: "submitting", form, operation });
    const valid = (): boolean =>
      active === current && !retired && !isRetiredSessionQueryClient(queryClient) && !abort.signal.aborted;
    const assertActive = (): void => {
      if (!valid()) throw new DOMException("大纲创建已停止等待", "AbortError");
    };
    const task = async (): Promise<OutlineNodeResource | undefined> => {
      let node: OutlineNodeResource;
      try {
        assertActive();
        node = await abortable(
          Promise.resolve().then(() => {
            // 排队之后可能已切换会话或卸载，必须在实际进入 executor 前再次确认所有权。
            assertActive();
            return execute(
              projectId,
              operation.body,
              {
                ...operation.identity,
                signal: abort.signal
              },
              assertActive
            );
          }),
          abort.signal
        );
      } catch (error: unknown) {
        if (!valid()) return undefined;
        // 发布终态前释放旧 attempt，使订阅通知内的用户动作可以建立自己的新 attempt。
        active = null;
        if (isKnownFailure(error)) {
          publish({ kind: "editing", form, error, baseline: Object.freeze({ operation, error }) });
        } else publish({ kind: "settlement_pending", form, operation, error });
        return undefined;
      }
      if (!valid()) return undefined;
      let refreshError: unknown = null;
      const deadline = new AbortController();
      const timer = setTimeout(() => {
        deadline.abort(new Error("大纲树刷新超时"));
      }, OUTLINE_CREATE_REFRESH_TIMEOUT_MS);
      const refreshSignal = AbortSignal.any([abort.signal, deadline.signal]);
      try {
        await abortable(refresh(queryClient, projectId, refreshSignal), refreshSignal);
      } catch (error: unknown) {
        refreshError = error;
      } finally {
        clearTimeout(timer);
      }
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
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    setForm(form) {
      ensureActive();
      if (state.kind !== "editing") throw new OutlineCreateControllerError("未结算的创建表单必须冻结");
      publish({ kind: "editing", form: Object.freeze({ ...form }), error: null, baseline: state.baseline });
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
        publish({ kind: "editing", form, error, baseline: state.baseline });
        return Promise.resolve(undefined);
      }
      if (state.baseline !== null && equalBody(body, state.baseline.operation.body)) {
        publish({ kind: "editing", form, error: state.baseline.error, baseline: state.baseline });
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
