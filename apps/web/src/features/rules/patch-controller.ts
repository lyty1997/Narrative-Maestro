/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：管理 Rule revision PATCH、未知结果对账和只读冲突证据。
 */
import {
  createUuidV7,
  UuidSchema,
  type RulePatchRequest,
  type RuleResource
} from "@narrative-maestro/shared";
import type { QueryClient } from "@tanstack/react-query";

import { ApiClientContractError, ApiError, type RequestContext } from "../../api/client.ts";
import { equalOperationJson, waitForOperation } from "../../api/operation-utils.ts";
import { invalidateRuleLists } from "../../api/query-cache.ts";
import { qk } from "../../api/query-keys.ts";
import { createRuleListInfiniteQueryOptions } from "../../api/query-options.ts";
import {
  isRetiredSessionQueryClient,
  subscribeSessionQueryClientRetirement
} from "../../api/session-query-client.ts";
import { fetchRuleListPage } from "./api.ts";
import { RulePatchResponseError, submitRulePatch } from "./patch-api.ts";
import {
  rulePatchBodyFromForm,
  rulePatchFormFromRule,
  snapshotRule,
  type RulePatchForm
} from "./patch-draft.ts";
import { isInvalidRuleListAuthority, projectAuthoritativeRules } from "./use-rule-list.ts";

export interface FrozenRulePatchAttempt {
  readonly projectId: string;
  readonly ruleId: string;
  readonly base: RuleResource;
  readonly form: RulePatchForm;
  readonly body: RulePatchRequest;
  readonly traceId: string;
}
export type RulePatchState =
  | Readonly<{
      kind: "editing";
      base: RuleResource;
      original: RulePatchForm;
      form: RulePatchForm;
      error: unknown;
    }>
  | Readonly<{ kind: "submitting" | "reconciling"; attempt: FrozenRulePatchAttempt }>
  | Readonly<{
      kind: "outcome_unknown";
      attempt: FrozenRulePatchAttempt;
      current: RuleResource | null;
      error: unknown;
      readError: unknown;
    }>
  | Readonly<{ kind: "conflict"; attempt: FrozenRulePatchAttempt; current: RuleResource }>
  | Readonly<{ kind: "failed_closed"; attempt: FrozenRulePatchAttempt; error: unknown }>
  | Readonly<{
      kind: "succeeded";
      attempt: FrozenRulePatchAttempt;
      rule: RuleResource;
      evidence: "response" | "observed";
      refreshError: unknown;
    }>;
export interface RulePatchController {
  readonly getSnapshot: () => RulePatchState;
  readonly subscribe: (listener: () => void) => () => void;
  readonly setForm: (form: RulePatchForm) => void;
  readonly submit: () => Promise<RuleResource | undefined>;
  readonly checkAgain: () => Promise<RuleResource | undefined>;
  readonly retryAfterReview: () => Promise<RuleResource | undefined>;
  readonly dispose: () => void;
}
export interface RulePatchDependencies {
  readonly execute?: (
    projectId: string,
    ruleId: string,
    body: RulePatchRequest,
    context: RequestContext,
    assertActive: () => void
  ) => Promise<RuleResource>;
  readonly readCurrent?: (
    client: QueryClient,
    base: Readonly<RuleResource>,
    signal: AbortSignal
  ) => Promise<RuleResource>;
  readonly refresh?: (client: QueryClient, projectId: string, signal: AbortSignal) => Promise<void>;
  readonly createTraceId?: () => string;
}
export class RulePatchControllerError extends Error {
  override readonly name = "RulePatchControllerError";
}
const RESPONSE_FAILURES = new Set([
  "unexpected_content_type",
  "malformed_json",
  "malformed_success_envelope",
  "malformed_error_envelope"
]);
const READ_TIMEOUT_MS = 30_000;

async function readCurrentRule(
  client: QueryClient,
  base: Readonly<RuleResource>,
  signal: AbortSignal
): Promise<RuleResource> {
  const filters = { chapter_number: base.chapter_number, volume_id: base.volume_id };
  const queryKey = qk.rules(base.project_id, filters);
  await client.cancelQueries({ queryKey, exact: true });
  signal.throwIfAborted();
  if (isRetiredSessionQueryClient(client)) throw new DOMException("Session 已轮换", "AbortError");
  await client.invalidateQueries({ queryKey, exact: true, refetchType: "none" });
  const options = createRuleListInfiniteQueryOptions(base.project_id, filters, (request, context) =>
    fetchRuleListPage(request, { ...context, signal: AbortSignal.any([context.signal, signal]) })
  );
  const data = await waitForOperation(client.infiniteQuery({ ...options, staleTime: 0 }), signal);
  signal.throwIfAborted();
  if (isRetiredSessionQueryClient(client)) throw new DOMException("Session 已轮换", "AbortError");
  const rows = projectAuthoritativeRules(data, {
    projectId: base.project_id,
    chapterNumber: base.chapter_number,
    volumeId: base.volume_id
  });
  if (rows.length !== 1 || data.pages.some((page) => page.next_cursor !== null))
    throw new RulePatchControllerError("权威章节查询未返回唯一 Rule");
  const current = rows[0];
  if (current === undefined) throw new RulePatchControllerError("Rule 不存在");
  return snapshotRule(current);
}
function matchesTarget(current: Readonly<RuleResource>, attempt: FrozenRulePatchAttempt): boolean {
  return (
    current.detailed_outline === (attempt.body.detailed_outline ?? attempt.base.detailed_outline) &&
    equalOperationJson(
      current.writing_constraints,
      attempt.body.writing_constraints ?? attempt.base.writing_constraints
    ) &&
    equalOperationJson(current.hook_design, attempt.body.hook_design ?? attempt.base.hook_design)
  );
}
function unknownFailure(error: unknown): boolean {
  if (error instanceof ApiError) return error.httpStatus >= 500;
  return !(error instanceof ApiClientContractError) || RESPONSE_FAILURES.has(error.reason);
}

function invalidReconciliationRead(error: unknown): boolean {
  // 代理的 5xx 也可能返回非 JSON 或损坏错误封套；客户端无法判断状态时只允许再次读取。
  if (
    error instanceof ApiClientContractError &&
    (error.reason === "unexpected_content_type" ||
      error.reason === "malformed_json" ||
      error.reason === "malformed_error_envelope")
  )
    return false;
  return error instanceof RulePatchControllerError || isInvalidRuleListAuthority(error);
}

export function createRulePatchController(
  projectId: string,
  rule: Readonly<RuleResource>,
  client: QueryClient,
  dependencies: RulePatchDependencies = {}
): RulePatchController {
  const base = snapshotRule(rule);
  if (
    !UuidSchema.safeParse(projectId).success ||
    projectId !== projectId.toLowerCase() ||
    base.project_id !== projectId ||
    base.id !== base.id.toLowerCase()
  )
    throw new RulePatchControllerError("Rule PATCH 的项目或资源身份不一致");
  const execute = dependencies.execute ?? submitRulePatch;
  const readCurrent = dependencies.readCurrent ?? readCurrentRule;
  const refresh =
    dependencies.refresh ??
    ((queryClient: QueryClient, id: string, signal: AbortSignal) =>
      waitForOperation(invalidateRuleLists(queryClient, id, signal), signal));
  const createTraceId = dependencies.createTraceId ?? createUuidV7;
  const original = rulePatchFormFromRule(base);
  let state: RulePatchState = Object.freeze({ kind: "editing", base, original, form: original, error: null });
  let retired = false;
  let disposed = false;
  const listeners = new Set<() => void>();
  let active: { abort: AbortController; promise: Promise<RuleResource | undefined> } | null = null;
  const publish = (next: RulePatchState): void => {
    state = Object.freeze(next);
    for (const listener of [...listeners]) listener();
  };
  const ensureActive = (): void => {
    if (retired || isRetiredSessionQueryClient(client))
      throw new RulePatchControllerError("Rule PATCH 控制器已退休");
  };
  function run(
    attempt: FrozenRulePatchAttempt,
    mode: "write" | "read",
    originalError?: unknown
  ): Promise<RuleResource | undefined> {
    if (active !== null) return active.promise;
    ensureActive();
    const abort = new AbortController();
    let settle: ((value: RuleResource | undefined) => void) | undefined;
    const promise = new Promise<RuleResource | undefined>((resolve) => {
      settle = resolve;
    });
    const currentAttempt = { abort, promise };
    active = currentAttempt;
    publish({ kind: mode === "write" ? "submitting" : "reconciling", attempt });
    const valid = (): boolean =>
      active === currentAttempt && !retired && !isRetiredSessionQueryClient(client) && !abort.signal.aborted;
    const assertActive = (): void => {
      if (!valid()) throw new DOMException("Rule PATCH 已停止等待", "AbortError");
    };
    const finish = (next: RulePatchState): void => {
      active = null;
      publish(next);
    };
    const checked = (value: unknown): RuleResource => {
      let result: RuleResource;
      try {
        result = snapshotRule(value);
      } catch {
        throw new RulePatchControllerError("Rule 对账数据不合法");
      }
      if (
        result.id.toLowerCase() !== attempt.ruleId ||
        result.project_id.toLowerCase() !== projectId ||
        result.volume_id.toLowerCase() !== attempt.base.volume_id.toLowerCase() ||
        result.chapter_number !== attempt.base.chapter_number
      )
        throw new RulePatchControllerError("Rule 对账身份不一致");
      return result;
    };
    const timed = async <T>(operation: (signal: AbortSignal) => Promise<T>): Promise<T> => {
      const deadline = new AbortController();
      const timer = setTimeout(() => {
        deadline.abort(new Error("Rule 读取超时"));
      }, READ_TIMEOUT_MS);
      const signal = AbortSignal.any([abort.signal, deadline.signal]);
      try {
        assertActive();
        signal.throwIfAborted();
        return await waitForOperation(operation(signal), signal);
      } finally {
        clearTimeout(timer);
      }
    };
    const success = async (
      updated: RuleResource,
      evidence: "response" | "observed"
    ): Promise<RuleResource | undefined> => {
      if (!valid()) return undefined;
      let refreshError: unknown = null;
      try {
        await timed((signal) => refresh(client, projectId, signal));
      } catch (error: unknown) {
        refreshError = error;
      }
      if (!valid()) return undefined;
      finish({ kind: "succeeded", attempt, rule: updated, evidence, refreshError });
      return updated;
    };
    const reconcile = async (cause: unknown): Promise<RuleResource | undefined> => {
      if (!valid()) return undefined;
      let current: RuleResource;
      try {
        current = checked(await timed((signal) => readCurrent(client, attempt.base, signal)));
      } catch (error: unknown) {
        if (valid())
          finish(
            invalidReconciliationRead(error)
              ? { kind: "failed_closed", attempt, error }
              : { kind: "outcome_unknown", attempt, current: null, error: cause, readError: error }
          );
        return undefined;
      }
      if (!valid()) return undefined;
      if (current.revision < attempt.base.revision) {
        finish({ kind: "failed_closed", attempt, error: new RulePatchControllerError("Rule revision 回退") });
      } else if (current.revision === attempt.base.revision) {
        if (!equalOperationJson(current, attempt.base))
          finish({
            kind: "failed_closed",
            attempt,
            error: new RulePatchControllerError("同 revision 的 Rule 内容不一致")
          });
        else finish({ kind: "outcome_unknown", attempt, current, error: cause, readError: null });
      } else if (matchesTarget(current, attempt)) return success(current, "observed");
      else finish({ kind: "conflict", attempt, current });
      return undefined;
    };
    const task = async (): Promise<RuleResource | undefined> => {
      if (!valid()) return undefined;
      if (mode === "read") return reconcile(originalError);
      let updated: RuleResource;
      try {
        updated = checked(
          await waitForOperation(
            Promise.resolve().then(() => {
              assertActive();
              return execute(
                projectId,
                attempt.ruleId,
                attempt.body,
                { traceId: attempt.traceId, signal: abort.signal },
                assertActive
              );
            }),
            abort.signal
          )
        );
        const expectedRevision = attempt.base.revision + (Object.keys(attempt.body).length > 1 ? 1 : 0);
        if (updated.revision !== expectedRevision || !matchesTarget(updated, attempt))
          throw new RulePatchResponseError("Rule 更新响应与目标或 revision 不一致");
      } catch (error: unknown) {
        if (!valid()) return undefined;
        if (error instanceof ApiError && error.errorCode === "rule.revision_conflict") {
          try {
            if (error.httpStatus !== 409) throw new RulePatchControllerError("Rule 冲突状态非法");
            const current = checked(error.current);
            if (
              Object.hasOwn(error.params, "rule_id") &&
              (typeof error.params["rule_id"] !== "string" ||
                error.params["rule_id"].toLowerCase() !== current.id.toLowerCase())
            )
              throw new RulePatchControllerError("冲突参数与 Rule 身份不一致");
            if (current.revision <= attempt.base.revision)
              throw new RulePatchControllerError("冲突 revision 未推进");
            finish({ kind: "conflict", attempt, current });
          } catch (failure: unknown) {
            finish({ kind: "failed_closed", attempt, error: failure });
          }
          return undefined;
        }
        if (error instanceof ApiError && error.errorCode === "rule.not_found") {
          finish({ kind: "failed_closed", attempt, error });
          return undefined;
        }
        if (unknownFailure(error)) {
          publish({ kind: "reconciling", attempt });
          return reconcile(error);
        }
        finish({
          kind: "editing",
          base: attempt.base,
          original: rulePatchFormFromRule(attempt.base),
          form: attempt.form,
          error
        });
        return undefined;
      }
      return success(updated, "response");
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
  const unsubscribeRetirement = subscribeSessionQueryClientRetirement(client, () => {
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
      if (state.kind !== "editing") throw new RulePatchControllerError("非编辑态不能修改表单");
      publish({ ...state, form: Object.freeze({ ...form }), error: null });
    },
    submit() {
      ensureActive();
      if (active !== null) return active.promise;
      if (state.kind !== "editing") return Promise.resolve(undefined);
      let body: RulePatchRequest;
      try {
        body = rulePatchBodyFromForm(state.base, state.original, state.form);
      } catch (error: unknown) {
        publish({ ...state, error });
        return Promise.resolve(undefined);
      }
      return run(
        Object.freeze({
          projectId,
          ruleId: state.base.id,
          base: state.base,
          form: state.form,
          body,
          traceId: createTraceId()
        }),
        "write"
      );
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
