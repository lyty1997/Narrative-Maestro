/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：持有大纲叶子删除身份、权威树对账与服务端冲突证据。
 */

import {
  createUuidV7,
  OutlineDeleteResponseSchema,
  OutlineRevisionConflictCurrentSchema,
  OutlineTreeNodeResourceSchema,
  UuidSchema,
  type OutlineDeleteRequest,
  type OutlineDeleteResponse,
  type OutlineNodeResource,
  type OutlineTreeNodeResource,
  type OutlineTreeResponse
} from "@narrative-maestro/shared";
import type { QueryClient } from "@tanstack/react-query";

import { ApiClientContractError, ApiError, type OperationIdentity } from "../../api/client.ts";
import { createIdempotencyKey, type IdempotencyKey } from "../../api/idempotency.ts";
import {
  isRetiredSessionQueryClient,
  subscribeSessionQueryClientRetirement
} from "../../api/session-query-client.ts";
import { OutlineDeleteResponseError, submitOutlineDelete } from "./delete-api.ts";
import { waitForOutlineOperation } from "./operation-utils.ts";
import { snapshotOutlineNode } from "./patch-draft.ts";
import { findOutlineTreeNode, readFreshOutlineTree } from "./tree-refresh.ts";

export interface FrozenOutlineDeleteOperation {
  readonly projectId: string;
  readonly outlineId: string;
  readonly base: OutlineNodeResource;
  readonly body: OutlineDeleteRequest;
  readonly identity: Readonly<{ idempotencyKey: IdempotencyKey; traceId: string }>;
}

export type OutlineDeleteState =
  | Readonly<{ kind: "ready"; error: unknown }>
  | Readonly<{ kind: "submitting" | "reconciling"; operation: FrozenOutlineDeleteOperation }>
  | Readonly<{
      kind: "settlement_pending";
      operation: FrozenOutlineDeleteOperation;
      current: OutlineNodeResource | null;
      error: unknown;
      readError: unknown;
    }>
  | Readonly<{
      kind: "has_children";
      operation: FrozenOutlineDeleteOperation;
      error: unknown;
      readError: unknown;
    }>
  | Readonly<{ kind: "conflict"; operation: FrozenOutlineDeleteOperation; current: OutlineNodeResource }>
  | Readonly<{ kind: "failed_closed"; operation: FrozenOutlineDeleteOperation; error: unknown }>
  | Readonly<{
      kind: "succeeded";
      operation: FrozenOutlineDeleteOperation;
      evidence: "response" | "observed";
      response: OutlineDeleteResponse | null;
      refreshError: unknown;
    }>;

export interface OutlineDeleteController {
  readonly outlineId: string;
  readonly getSnapshot: () => OutlineDeleteState;
  readonly subscribe: (listener: () => void) => () => void;
  readonly confirm: (node: OutlineTreeNodeResource) => Promise<void>;
  readonly continueDelete: () => Promise<void>;
  readonly checkAgain: () => Promise<void>;
  readonly resetAfterChildren: () => void;
  readonly dispose: () => void;
}

export interface OutlineDeleteDependencies {
  readonly execute?: (
    projectId: string,
    outlineId: string,
    body: OutlineDeleteRequest,
    identity: OperationIdentity,
    assertActive: () => void
  ) => Promise<OutlineDeleteResponse>;
  readonly readTree?: (
    queryClient: QueryClient,
    projectId: string,
    signal: AbortSignal
  ) => Promise<OutlineTreeResponse>;
  readonly createKey?: () => IdempotencyKey;
  readonly createTraceId?: () => string;
}

export class OutlineDeleteControllerError extends Error {
  override readonly name = "OutlineDeleteControllerError";
}

const RESPONSE_FAILURES = new Set([
  "unexpected_content_type",
  "malformed_json",
  "malformed_success_envelope",
  "malformed_error_envelope"
]);
export const OUTLINE_DELETE_READ_TIMEOUT_MS = 30_000;

function isKnownFailure(error: unknown): boolean {
  if (error instanceof ApiError) {
    return error.httpStatus < 500 && error.errorCode !== "request.idempotency_in_progress";
  }
  return error instanceof ApiClientContractError && !RESPONSE_FAILURES.has(error.reason);
}

function snapshotTreeNode(node: OutlineTreeNodeResource): OutlineNodeResource {
  const fields: Record<string, unknown> = { ...node };
  delete fields["children"];
  return snapshotOutlineNode(fields);
}

export function createOutlineDeleteController(
  projectId: string,
  outlineId: string,
  queryClient: QueryClient,
  dependencies: OutlineDeleteDependencies = {}
): OutlineDeleteController {
  if (
    !UuidSchema.safeParse(projectId).success ||
    !UuidSchema.safeParse(outlineId).success ||
    projectId !== projectId.toLowerCase() ||
    outlineId !== outlineId.toLowerCase()
  ) {
    throw new OutlineDeleteControllerError("大纲删除项目和节点必须是 lowercase canonical UUID");
  }
  const execute = dependencies.execute ?? submitOutlineDelete;
  const readTree = dependencies.readTree ?? readFreshOutlineTree;
  const createKey = dependencies.createKey ?? (() => createIdempotencyKey("outline.delete"));
  const createTraceId = dependencies.createTraceId ?? createUuidV7;
  const listeners = new Set<() => void>();
  let state: OutlineDeleteState = Object.freeze({ kind: "ready", error: null });
  let retired = false;
  let disposed = false;
  let active: { abort: AbortController; promise: Promise<void> } | null = null;

  function publish(next: OutlineDeleteState): void {
    state = Object.freeze(next);
    for (const listener of [...listeners]) listener();
  }
  function ensureActive(): void {
    if (retired || isRetiredSessionQueryClient(queryClient)) {
      throw new OutlineDeleteControllerError("大纲删除控制器已退休");
    }
  }
  function run(
    operation: FrozenOutlineDeleteOperation,
    mode: "write" | "read",
    originalError?: unknown
  ): Promise<void> {
    if (active !== null) return active.promise;
    ensureActive();
    const abort = new AbortController();
    let settle: (() => void) | undefined;
    const promise = new Promise<void>((resolve) => {
      settle = resolve;
    });
    const owner = { abort, promise };
    active = owner;
    publish({ kind: mode === "write" ? "submitting" : "reconciling", operation });
    const valid = (): boolean =>
      active === owner && !retired && !isRetiredSessionQueryClient(queryClient) && !abort.signal.aborted;
    const assertActive = (): void => {
      if (!valid()) throw new DOMException("大纲删除已停止等待", "AbortError");
    };
    const finish = (next: OutlineDeleteState): void => {
      active = null;
      publish(next);
    };
    const readWithDeadline = async (): Promise<OutlineTreeResponse> => {
      const deadline = new AbortController();
      const timer = setTimeout(() => {
        deadline.abort(new Error("大纲树读取超时"));
      }, OUTLINE_DELETE_READ_TIMEOUT_MS);
      const signal = AbortSignal.any([abort.signal, deadline.signal]);
      try {
        assertActive();
        signal.throwIfAborted();
        const tree = await waitForOutlineOperation(readTree(queryClient, projectId, signal), signal);
        if (tree.project_id !== projectId) throw new OutlineDeleteControllerError("权威树项目身份不一致");
        return tree;
      } finally {
        clearTimeout(timer);
      }
    };
    const reconcile = async (cause: unknown): Promise<void> => {
      if (!valid()) return;
      try {
        const tree = await readWithDeadline();
        if (!valid()) return;
        const found = findOutlineTreeNode(tree, outlineId);
        if (found === undefined) {
          finish({ kind: "succeeded", operation, evidence: "observed", response: null, refreshError: null });
        } else {
          const current = snapshotTreeNode(found);
          if (current.id !== outlineId || current.project_id !== projectId)
            throw new OutlineDeleteControllerError("对账节点身份不一致");
          finish({ kind: "settlement_pending", operation, current, error: cause, readError: null });
        }
      } catch (error: unknown) {
        if (valid()) {
          finish(
            error instanceof OutlineDeleteControllerError
              ? { kind: "failed_closed", operation, error }
              : { kind: "settlement_pending", operation, current: null, error: cause, readError: error }
          );
        }
      }
    };
    const task = async (): Promise<void> => {
      if (!valid()) return;
      if (mode === "read") return reconcile(originalError);
      let response: OutlineDeleteResponse;
      try {
        const value = await waitForOutlineOperation(
          Promise.resolve().then(() => {
            assertActive();
            return execute(
              projectId,
              outlineId,
              operation.body,
              { ...operation.identity, signal: abort.signal },
              assertActive
            );
          }),
          abort.signal
        );
        response = Object.freeze(OutlineDeleteResponseSchema.parse(value));
        if (response.outline_id !== outlineId || response.revision !== operation.body.revision + 1)
          throw new OutlineDeleteResponseError("删除响应与冻结身份或 revision 不一致");
      } catch (error: unknown) {
        if (!valid()) return;
        if (error instanceof ApiError && error.errorCode === "outline.revision_conflict") {
          try {
            if (error.httpStatus !== 409) throw new OutlineDeleteControllerError("冲突响应状态非法");
            const parsed = OutlineRevisionConflictCurrentSchema.parse(error.current);
            const current = snapshotOutlineNode(parsed);
            if (
              current.project_id !== projectId ||
              current.id !== outlineId ||
              current.revision <= operation.base.revision
            )
              throw new OutlineDeleteControllerError("冲突 current 身份或 revision 非法");
            if (Object.hasOwn(error.params, "outline_id")) {
              const id = error.params["outline_id"];
              if (typeof id !== "string" || id.toLowerCase() !== outlineId)
                throw new OutlineDeleteControllerError("冲突参数与节点身份不一致");
            }
            finish({ kind: "conflict", operation, current });
          } catch (failure: unknown) {
            finish({ kind: "failed_closed", operation, error: failure });
          }
          return;
        }
        if (error instanceof ApiError && error.errorCode === "outline.has_children") {
          if (error.httpStatus !== 409) {
            finish({
              kind: "failed_closed",
              operation,
              error: new OutlineDeleteControllerError("子节点冲突状态非法")
            });
            return;
          }
          let readError: unknown = null;
          try {
            await readWithDeadline();
          } catch (failure: unknown) {
            readError = failure;
          }
          if (valid()) finish({ kind: "has_children", operation, error, readError });
          return;
        }
        if (!isKnownFailure(error)) {
          publish({ kind: "reconciling", operation });
          return reconcile(error);
        }
        finish({ kind: "ready", error });
        return;
      }
      if (!valid()) return;
      let refreshError: unknown = null;
      try {
        const tree = await readWithDeadline();
        if (findOutlineTreeNode(tree, outlineId) !== undefined)
          throw new OutlineDeleteControllerError("删除已确认，但权威树仍包含目标节点");
      } catch (error: unknown) {
        refreshError = error;
      }
      if (valid()) finish({ kind: "succeeded", operation, evidence: "response", response, refreshError });
    };
    void task().then(
      () => {
        if (active === owner) active = null;
        settle?.();
      },
      (error: unknown) => {
        if (valid()) finish({ kind: "failed_closed", operation, error });
        settle?.();
      }
    );
    return promise;
  }
  const unsubscribeRetirement = subscribeSessionQueryClientRetirement(queryClient, () => {
    retired = true;
    active?.abort.abort();
  });
  return {
    outlineId,
    getSnapshot: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    confirm(node) {
      ensureActive();
      if (active !== null) return active.promise;
      if (state.kind !== "ready") return Promise.resolve();
      let base: OutlineNodeResource;
      try {
        const selected = OutlineTreeNodeResourceSchema.parse(node);
        if (selected.project_id !== projectId || selected.id !== outlineId || selected.children.length !== 0)
          throw new OutlineDeleteControllerError("只能删除当前项目中选定的可见叶子");
        base = snapshotTreeNode(selected);
      } catch (error: unknown) {
        publish({ kind: "ready", error });
        return Promise.resolve();
      }
      const operation = Object.freeze({
        projectId,
        outlineId,
        base,
        body: Object.freeze({ revision: base.revision }),
        identity: Object.freeze({ idempotencyKey: createKey(), traceId: createTraceId() })
      });
      return run(operation, "write");
    },
    continueDelete() {
      ensureActive();
      if (active !== null) return active.promise;
      return state.kind === "settlement_pending" && state.current !== null
        ? run(state.operation, "write")
        : Promise.resolve();
    },
    checkAgain() {
      ensureActive();
      if (active !== null) return active.promise;
      return state.kind === "settlement_pending"
        ? run(state.operation, "read", state.error)
        : Promise.resolve();
    },
    resetAfterChildren() {
      ensureActive();
      if (state.kind === "has_children") publish({ kind: "ready", error: null });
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
