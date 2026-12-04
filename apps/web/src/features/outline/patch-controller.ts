/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：持有大纲 revision PATCH 与未知结果对账，不自动重发或乐观写树。
 */

import {
  createUuidV7,
  OutlineRevisionConflictCurrentSchema,
  OutlineTreeNodeResourceSchema,
  UuidSchema,
  type OutlineNodeResource,
  type OutlinePatchRequest,
  type OutlineTreeNodeResource,
  type OutlineTreeResponse
} from "@narrative-maestro/shared";
import type { QueryClient } from "@tanstack/react-query";

import { ApiClientContractError, ApiError, type RequestContext } from "../../api/client.ts";
import {
  isRetiredSessionQueryClient,
  subscribeSessionQueryClientRetirement
} from "../../api/session-query-client.ts";
import { equalOutlineJson, waitForOutlineOperation } from "./operation-utils.ts";
import { OutlinePatchResponseError, submitOutlinePatch } from "./patch-api.ts";
import {
  outlinePatchBodyFromForm,
  outlinePatchFormFromNode,
  snapshotOutlineNode,
  type OutlinePatchForm
} from "./patch-draft.ts";
import { readFreshOutlineTree, refreshOutlineTree } from "./tree-refresh.ts";

export interface FrozenOutlinePatchAttempt {
  readonly projectId: string;
  readonly outlineId: string;
  readonly base: OutlineNodeResource;
  readonly form: OutlinePatchForm;
  readonly body: OutlinePatchRequest;
  readonly traceId: string;
}

export type OutlinePatchState =
  | Readonly<{
      kind: "editing";
      base: OutlineNodeResource;
      original: OutlinePatchForm;
      form: OutlinePatchForm;
      error: unknown;
      refreshError: unknown;
    }>
  | Readonly<{ kind: "submitting" | "reconciling"; attempt: FrozenOutlinePatchAttempt }>
  | Readonly<{
      kind: "outcome_unknown";
      attempt: FrozenOutlinePatchAttempt;
      current: OutlineNodeResource | null;
      error: unknown;
      readError: unknown;
    }>
  | Readonly<{ kind: "conflict"; attempt: FrozenOutlinePatchAttempt; current: OutlineNodeResource }>
  | Readonly<{ kind: "failed_closed"; attempt: FrozenOutlinePatchAttempt; error: unknown }>
  | Readonly<{
      kind: "succeeded";
      attempt: FrozenOutlinePatchAttempt;
      node: OutlineNodeResource;
      evidence: "response" | "observed";
      refreshError: unknown;
    }>;

export interface OutlinePatchController {
  readonly getSnapshot: () => OutlinePatchState;
  readonly subscribe: (listener: () => void) => () => void;
  readonly setForm: (form: OutlinePatchForm) => void;
  readonly submit: () => Promise<OutlineNodeResource | undefined>;
  readonly checkAgain: () => Promise<OutlineNodeResource | undefined>;
  readonly retryAfterReview: () => Promise<OutlineNodeResource | undefined>;
  readonly dispose: () => void;
}

export interface OutlinePatchDependencies {
  readonly execute?: (
    projectId: string,
    outlineId: string,
    body: OutlinePatchRequest,
    context: RequestContext,
    assertActive: () => void
  ) => Promise<OutlineNodeResource>;
  readonly readCurrent?: (
    queryClient: QueryClient,
    projectId: string,
    outlineId: string,
    signal: AbortSignal
  ) => Promise<OutlineNodeResource>;
  readonly refresh?: (queryClient: QueryClient, projectId: string, signal: AbortSignal) => Promise<void>;
  readonly createTraceId?: () => string;
}

export class OutlinePatchControllerError extends Error {
  override readonly name = "OutlinePatchControllerError";
}

const RESPONSE_FAILURES = new Set([
  "unexpected_content_type",
  "malformed_json",
  "malformed_success_envelope",
  "malformed_error_envelope"
]);
const READ_TIMEOUT_MS = 30_000;

function findTreeNode(tree: OutlineTreeResponse, outlineId: string): OutlineTreeNodeResource | undefined {
  const pending = [...tree.nodes];
  while (pending.length > 0) {
    const node = pending.pop();
    if (node === undefined) break;
    if (node.id === outlineId) return node;
    for (const child of node.children) pending.push(child);
  }
  return undefined;
}

async function readCurrentTreeNode(
  queryClient: QueryClient,
  projectId: string,
  outlineId: string,
  signal: AbortSignal
): Promise<OutlineNodeResource> {
  const tree = await readFreshOutlineTree(queryClient, projectId, signal);
  const found = findTreeNode(tree, outlineId);
  if (found === undefined) throw new OutlinePatchControllerError("权威树中不存在目标节点");
  const node: Record<string, unknown> = { ...found };
  delete node["children"];
  return snapshotOutlineNode(node);
}

function matchesPatch(current: OutlineNodeResource, attempt: FrozenOutlinePatchAttempt): boolean {
  const { base, body } = attempt;
  return (
    current.title === (body.title ?? base.title) &&
    current.body === (body.body ?? base.body) &&
    current.order_index === (body.order_index ?? base.order_index) &&
    equalOutlineJson(current.metadata, body.metadata ?? base.metadata)
  );
}

function unknownFailure(error: unknown): boolean {
  if (error instanceof ApiError) return error.httpStatus >= 500;
  return !(error instanceof ApiClientContractError) || RESPONSE_FAILURES.has(error.reason);
}

export function createOutlinePatchController(
  projectId: string,
  node: OutlineNodeResource | OutlineTreeNodeResource,
  queryClient: QueryClient,
  dependencies: OutlinePatchDependencies = {}
): OutlinePatchController {
  let base: OutlineNodeResource;
  if ("children" in node) {
    const selected = OutlineTreeNodeResourceSchema.parse(node);
    const fields: Record<string, unknown> = { ...selected };
    delete fields["children"];
    base = snapshotOutlineNode(fields);
  } else {
    base = snapshotOutlineNode(node);
  }
  if (
    !UuidSchema.safeParse(projectId).success ||
    projectId !== projectId.toLowerCase() ||
    base.project_id !== projectId ||
    base.id !== base.id.toLowerCase()
  ) {
    throw new OutlinePatchControllerError("大纲 PATCH 的项目或节点身份不一致");
  }
  const execute = dependencies.execute ?? submitOutlinePatch;
  const readCurrent = dependencies.readCurrent ?? readCurrentTreeNode;
  const refresh = dependencies.refresh ?? refreshOutlineTree;
  const createTraceId = dependencies.createTraceId ?? createUuidV7;
  const original = outlinePatchFormFromNode(base);
  let state: OutlinePatchState = Object.freeze({
    kind: "editing",
    base,
    original,
    form: original,
    error: null,
    refreshError: null
  });
  let retired = false;
  let disposed = false;
  const listeners = new Set<() => void>();
  let active: { abort: AbortController; promise: Promise<OutlineNodeResource | undefined> } | null = null;

  function publish(next: OutlinePatchState): void {
    state = Object.freeze(next);
    for (const listener of [...listeners]) listener();
  }
  function ensureActive(): void {
    if (retired || isRetiredSessionQueryClient(queryClient))
      throw new OutlinePatchControllerError("大纲 PATCH 控制器已退休");
  }
  function run(
    attempt: FrozenOutlinePatchAttempt,
    mode: "write" | "read",
    originalError?: unknown
  ): Promise<OutlineNodeResource | undefined> {
    if (active !== null) return active.promise;
    ensureActive();
    const abort = new AbortController();
    let settle: ((value: OutlineNodeResource | undefined) => void) | undefined;
    const promise = new Promise<OutlineNodeResource | undefined>((resolve) => {
      settle = resolve;
    });
    const currentAttempt = { abort, promise };
    active = currentAttempt;
    publish({ kind: mode === "write" ? "submitting" : "reconciling", attempt });
    const valid = (): boolean =>
      active === currentAttempt &&
      !retired &&
      !isRetiredSessionQueryClient(queryClient) &&
      !abort.signal.aborted;
    const assertActive = (): void => {
      if (!valid()) throw new DOMException("大纲 PATCH 已停止等待", "AbortError");
    };
    const finish = (next: OutlinePatchState): void => {
      active = null;
      publish(next);
    };
    const checkedNode = (value: unknown): OutlineNodeResource => {
      let result: OutlineNodeResource;
      try {
        result = snapshotOutlineNode(value);
      } catch {
        throw new OutlinePatchControllerError("对账节点结构非法");
      }
      if (result.id !== attempt.outlineId || result.project_id !== projectId)
        throw new OutlinePatchControllerError("对账节点身份不一致");
      return result;
    };
    const readWithDeadline = async <T>(operation: (signal: AbortSignal) => Promise<T>): Promise<T> => {
      const deadline = new AbortController();
      const timer = setTimeout(() => {
        deadline.abort(new Error("大纲树读取超时"));
      }, READ_TIMEOUT_MS);
      const signal = AbortSignal.any([abort.signal, deadline.signal]);
      try {
        assertActive();
        signal.throwIfAborted();
        return await waitForOutlineOperation(operation(signal), signal);
      } finally {
        clearTimeout(timer);
      }
    };
    const reconcile = async (cause: unknown): Promise<OutlineNodeResource | undefined> => {
      if (!valid()) return undefined;
      let current: OutlineNodeResource;
      try {
        current = checkedNode(
          await readWithDeadline((signal) => readCurrent(queryClient, projectId, attempt.outlineId, signal))
        );
      } catch (error: unknown) {
        if (valid())
          finish(
            error instanceof OutlinePatchControllerError
              ? { kind: "failed_closed", attempt, error }
              : { kind: "outcome_unknown", attempt, current: null, error: cause, readError: error }
          );
        return undefined;
      }
      if (!valid()) return undefined;
      if (current.revision < attempt.base.revision) {
        finish({
          kind: "failed_closed",
          attempt,
          error: new OutlinePatchControllerError("权威节点 revision 回退")
        });
      } else if (current.revision === attempt.base.revision) {
        if (!equalOutlineJson(current, attempt.base)) {
          finish({
            kind: "failed_closed",
            attempt,
            error: new OutlinePatchControllerError("同 revision 的节点内容不一致")
          });
        } else finish({ kind: "outcome_unknown", attempt, current, error: cause, readError: null });
      } else if (matchesPatch(current, attempt)) {
        finish({ kind: "succeeded", attempt, node: current, evidence: "observed", refreshError: null });
        return current;
      } else finish({ kind: "conflict", attempt, current });
      return undefined;
    };
    const task = async (): Promise<OutlineNodeResource | undefined> => {
      if (!valid()) return undefined;
      if (mode === "read") return reconcile(originalError);
      let updated: OutlineNodeResource;
      try {
        updated = checkedNode(
          await waitForOutlineOperation(
            Promise.resolve().then(() => {
              assertActive();
              return execute(
                projectId,
                attempt.outlineId,
                attempt.body,
                { traceId: attempt.traceId, signal: abort.signal },
                assertActive
              );
            }),
            abort.signal
          )
        );
        const expectedRevision = attempt.base.revision + (Object.keys(attempt.body).length > 1 ? 1 : 0);
        if (
          updated.revision !== expectedRevision ||
          updated.parent_id !== attempt.base.parent_id ||
          updated.node_type !== attempt.base.node_type ||
          !matchesPatch(updated, attempt)
        ) {
          throw new OutlinePatchResponseError("大纲更新响应不符合本次修订和目标字段");
        }
      } catch (error: unknown) {
        if (!valid()) return undefined;
        if (error instanceof ApiError && error.errorCode === "outline.revision_conflict") {
          try {
            if (error.httpStatus !== 409) throw new OutlinePatchControllerError("冲突响应状态非法");
            const parsed = OutlineRevisionConflictCurrentSchema.parse(error.current);
            const current = checkedNode(parsed);
            if (Object.hasOwn(error.params, "outline_id")) {
              const reportedId = error.params["outline_id"];
              if (typeof reportedId !== "string" || reportedId.toLowerCase() !== current.id.toLowerCase()) {
                throw new OutlinePatchControllerError("冲突参数与节点身份不一致");
              }
            }
            if (current.revision <= attempt.base.revision)
              throw new OutlinePatchControllerError("冲突节点 revision 未推进");
            finish({ kind: "conflict", attempt, current });
          } catch (failure: unknown) {
            finish({ kind: "failed_closed", attempt, error: failure });
          }
          return undefined;
        }
        if (error instanceof ApiError && error.errorCode === "outline.order_conflict") {
          if (error.httpStatus !== 409) {
            finish({
              kind: "failed_closed",
              attempt,
              error: new OutlinePatchControllerError("排序冲突响应状态非法")
            });
            return undefined;
          }
          let refreshError: unknown = null;
          try {
            await readWithDeadline((signal) => refresh(queryClient, projectId, signal));
          } catch (failure: unknown) {
            refreshError = failure;
          }
          if (valid())
            finish({
              kind: "editing",
              base: attempt.base,
              original: outlinePatchFormFromNode(attempt.base),
              form: attempt.form,
              error,
              refreshError
            });
          return undefined;
        }
        if (unknownFailure(error)) {
          publish({ kind: "reconciling", attempt });
          return reconcile(error);
        }
        finish({
          kind: "editing",
          base: attempt.base,
          original: outlinePatchFormFromNode(attempt.base),
          form: attempt.form,
          error,
          refreshError: null
        });
        return undefined;
      }
      if (!valid()) return undefined;
      let refreshError: unknown = null;
      try {
        await readWithDeadline((signal) => refresh(queryClient, projectId, signal));
      } catch (error: unknown) {
        refreshError = error;
      }
      if (!valid()) return undefined;
      finish({ kind: "succeeded", attempt, node: updated, evidence: "response", refreshError });
      return updated;
    };
    void task().then(
      (value) => {
        if (active === currentAttempt) active = null;
        settle?.(value);
      },
      (error: unknown) => {
        if (valid()) finish({ kind: "failed_closed", attempt, error });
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
      if (state.kind !== "editing") throw new OutlinePatchControllerError("非编辑态禁止改写表单");
      publish({ ...state, form: Object.freeze({ ...form }), error: null });
    },
    submit() {
      ensureActive();
      if (active !== null) return active.promise;
      if (state.kind !== "editing") return Promise.resolve(undefined);
      let body: OutlinePatchRequest;
      try {
        body = outlinePatchBodyFromForm(state.base, state.original, state.form);
      } catch (error: unknown) {
        publish({ ...state, error });
        return Promise.resolve(undefined);
      }
      const attempt = Object.freeze({
        projectId,
        outlineId: state.base.id,
        base: state.base,
        form: state.form,
        body,
        traceId: createTraceId()
      });
      return run(attempt, "write");
    },
    checkAgain() {
      ensureActive();
      if (active !== null) return active.promise;
      return state.kind === "outcome_unknown"
        ? run(state.attempt, "read", state.error)
        : Promise.resolve(undefined);
    },
    retryAfterReview() {
      ensureActive();
      if (active !== null) return active.promise;
      if (state.kind !== "outcome_unknown" || state.current?.revision !== state.attempt.base.revision)
        return Promise.resolve(undefined);
      return run(Object.freeze({ ...state.attempt, traceId: createTraceId() }), "write");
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
