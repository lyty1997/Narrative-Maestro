/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：持有 Rule 创建的冻结命令、未知结果对账与章节冲突查询。
 */
import {
  createUuidV7,
  RuleCreateRequestSchema,
  RuleResourceSchema,
  UuidSchema,
  type RuleCreateRequest,
  type RuleResource
} from "@narrative-maestro/shared";
import type { QueryClient } from "@tanstack/react-query";

import { ApiClientContractError, ApiError, type OperationIdentity } from "../../api/client.ts";
import { createIdempotencyKey, type IdempotencyKey } from "../../api/idempotency.ts";
import { equalOperationJson, freezeOperationJson, waitForOperation } from "../../api/operation-utils.ts";
import { invalidateRuleLists } from "../../api/query-cache.ts";
import { qk } from "../../api/query-keys.ts";
import { createRuleListInfiniteQueryOptions } from "../../api/query-options.ts";
import {
  isRetiredSessionQueryClient,
  subscribeSessionQueryClientRetirement
} from "../../api/session-query-client.ts";
import { fetchRuleListPage } from "./api.ts";
import { submitRuleCreate, validateRuleCreateResponse } from "./create-api.ts";
import { projectAuthoritativeRules } from "./use-rule-list.ts";

export interface RuleCreateForm {
  readonly chapter_number: string;
  readonly volume_id: string;
  readonly detailed_outline: string;
  readonly writing_constraints: string;
  readonly hook_design: string;
}

export interface FrozenRuleCreateOperation {
  readonly projectId: string;
  readonly body: RuleCreateRequest;
  readonly identity: Readonly<{ idempotencyKey: IdempotencyKey; traceId: string }>;
}

export class RuleCreateInputError extends Error {
  override readonly name = "RuleCreateInputError";
}
export class RuleCreateControllerError extends Error {
  override readonly name = "RuleCreateControllerError";
}

type FailureBaseline = Readonly<{ operation: FrozenRuleCreateOperation; error: unknown }>;
export type RuleCreateState =
  | Readonly<{
      kind: "editing";
      form: RuleCreateForm;
      error: unknown;
      baseline: FailureBaseline | null;
      conflictRule: RuleResource | null;
      conflictRefreshError: unknown;
    }>
  | Readonly<{ kind: "submitting"; form: RuleCreateForm; operation: FrozenRuleCreateOperation }>
  | Readonly<{
      kind: "settlement_pending";
      form: RuleCreateForm;
      operation: FrozenRuleCreateOperation;
      error: unknown;
    }>
  | Readonly<{
      kind: "succeeded";
      form: RuleCreateForm;
      operation: FrozenRuleCreateOperation;
      rule: RuleResource;
      writerUnavailable: boolean;
      refreshError: unknown;
    }>;

export interface RuleCreateController {
  readonly getSnapshot: () => RuleCreateState;
  readonly subscribe: (listener: () => void) => () => void;
  readonly setForm: (form: RuleCreateForm) => void;
  readonly submit: () => Promise<RuleResource | undefined>;
  readonly continueCreate: () => Promise<RuleResource | undefined>;
  readonly startNew: () => void;
  readonly dispose: () => void;
}

export interface RuleCreateDependencies {
  readonly execute?: (
    projectId: string,
    body: RuleCreateRequest,
    identity: OperationIdentity,
    assertActive: () => void
  ) => Promise<RuleResource>;
  readonly createKey?: () => IdempotencyKey;
  readonly createTraceId?: () => string;
  readonly refresh?: (client: QueryClient, projectId: string, signal: AbortSignal) => Promise<void>;
  readonly findConflict?: (
    client: QueryClient,
    projectId: string,
    chapterNumber: number,
    signal: AbortSignal
  ) => Promise<RuleResource | null>;
}

export const RULE_CREATE_REFRESH_TIMEOUT_MS = 30_000;

export function emptyRuleCreateForm(): RuleCreateForm {
  return Object.freeze({
    chapter_number: "",
    volume_id: "",
    detailed_outline: "",
    writing_constraints: "{}",
    hook_design: "{}"
  });
}

export function ruleCreateBodyFromForm(form: Readonly<RuleCreateForm>): RuleCreateRequest {
  if (!/^[1-9][0-9]*$/u.test(form.chapter_number)) throw new RuleCreateInputError("章节号必须是正整数。");
  let constraints: unknown;
  let hook: unknown;
  try {
    constraints = JSON.parse(form.writing_constraints);
    hook = JSON.parse(form.hook_design);
  } catch {
    throw new RuleCreateInputError("写作约束和钩子必须是有效的 JSON 对象。");
  }
  const result = RuleCreateRequestSchema.safeParse({
    chapter_number: Number(form.chapter_number),
    volume_id: form.volume_id === "" ? null : form.volume_id.toLowerCase(),
    detailed_outline: form.detailed_outline,
    writing_constraints: constraints,
    hook_design: hook
  });
  if (!result.success) throw new RuleCreateInputError("章节、卷或 Rule 内容未通过校验。");
  freezeOperationJson(result.data);
  return result.data;
}

const POST_RESPONSE_FAILURES = new Set([
  "unexpected_content_type",
  "malformed_json",
  "malformed_success_envelope",
  "malformed_error_envelope"
]);
function isKnownFailure(error: unknown): boolean {
  if (error instanceof ApiError)
    return error.httpStatus < 500 && error.errorCode !== "request.idempotency_in_progress";
  return error instanceof ApiClientContractError && !POST_RESPONSE_FAILURES.has(error.reason);
}

async function findConflictRule(
  client: QueryClient,
  projectId: string,
  chapterNumber: number,
  signal: AbortSignal
): Promise<RuleResource | null> {
  // Rule 章节号在项目内唯一；显式卷不同也必须能找到冲突行。
  const filters = { chapter_number: chapterNumber, volume_id: null };
  const queryKey = qk.rules(projectId, filters);
  await client.cancelQueries({ queryKey, exact: true });
  signal.throwIfAborted();
  if (isRetiredSessionQueryClient(client)) throw new DOMException("Session 已轮换", "AbortError");
  await client.invalidateQueries({ queryKey, exact: true, refetchType: "none" });
  const options = createRuleListInfiniteQueryOptions(projectId, filters, (request, context) =>
    fetchRuleListPage(request, { ...context, signal: AbortSignal.any([context.signal, signal]) })
  );
  const data = await waitForOperation(client.infiniteQuery({ ...options, staleTime: 0 }), signal);
  signal.throwIfAborted();
  if (isRetiredSessionQueryClient(client)) throw new DOMException("Session 已轮换", "AbortError");
  const rows = projectAuthoritativeRules(data, { projectId, chapterNumber, volumeId: null });
  if (rows.length > 1 || data.pages.some((page) => page.next_cursor !== null))
    throw new RuleCreateControllerError("唯一章节的 Rule 查询返回多行或额外页");
  return rows[0] ?? null;
}

export function createRuleCreateController(
  projectId: string,
  client: QueryClient,
  dependencies: RuleCreateDependencies = {}
): RuleCreateController {
  if (!UuidSchema.safeParse(projectId).success || projectId !== projectId.toLowerCase())
    throw new RuleCreateControllerError("项目 ID 必须是规范 UUID");
  const execute = dependencies.execute ?? submitRuleCreate;
  const createKey = dependencies.createKey ?? (() => createIdempotencyKey("rule.create"));
  const createTraceId = dependencies.createTraceId ?? createUuidV7;
  const refresh =
    dependencies.refresh ??
    (async (queryClient: QueryClient, id: string, signal: AbortSignal) => {
      signal.throwIfAborted();
      if (isRetiredSessionQueryClient(queryClient)) throw new DOMException("Session 已轮换", "AbortError");
      await waitForOperation(invalidateRuleLists(queryClient, id, signal), signal);
    });
  const findConflict = dependencies.findConflict ?? findConflictRule;
  let state: RuleCreateState = Object.freeze({
    kind: "editing",
    form: emptyRuleCreateForm(),
    error: null,
    baseline: null,
    conflictRule: null,
    conflictRefreshError: null
  });
  let retired = false;
  let disposed = false;
  const listeners = new Set<() => void>();
  let active: { abort: AbortController; promise: Promise<RuleResource | undefined> } | null = null;
  const publish = (next: RuleCreateState): void => {
    state = Object.freeze(next);
    for (const listener of [...listeners]) listener();
  };
  const ensureActive = (): void => {
    if (retired || isRetiredSessionQueryClient(client))
      throw new RuleCreateControllerError("Rule 创建控制器已退休");
  };
  function run(
    operation: FrozenRuleCreateOperation,
    form: RuleCreateForm
  ): Promise<RuleResource | undefined> {
    if (active !== null) return active.promise;
    ensureActive();
    const abort = new AbortController();
    let settle: ((value: RuleResource | undefined) => void) | undefined;
    const promise = new Promise<RuleResource | undefined>((resolve) => {
      settle = resolve;
    });
    const current = { abort, promise };
    active = current;
    publish({ kind: "submitting", form, operation });
    const valid = (): boolean =>
      active === current && !retired && !isRetiredSessionQueryClient(client) && !abort.signal.aborted;
    const assertActive = (): void => {
      if (!valid()) throw new DOMException("Rule 创建已停止等待", "AbortError");
    };
    const task = async (): Promise<RuleResource | undefined> => {
      let rule: RuleResource;
      try {
        assertActive();
        const result = await waitForOperation(
          Promise.resolve().then(() => {
            assertActive();
            return execute(
              projectId,
              operation.body,
              { ...operation.identity, signal: abort.signal },
              assertActive
            );
          }),
          abort.signal
        );
        rule = validateRuleCreateResponse(result, operation.projectId, operation.body);
      } catch (error: unknown) {
        if (!valid()) return undefined;
        if (error instanceof ApiError && error.errorCode === "rule.chapter_conflict") {
          let conflictRule: RuleResource | null = null;
          let conflictRefreshError: unknown = null;
          const deadline = new AbortController();
          const timer = setTimeout(() => {
            deadline.abort(new Error("Rule 查询超时"));
          }, RULE_CREATE_REFRESH_TIMEOUT_MS);
          const signal = AbortSignal.any([abort.signal, deadline.signal]);
          try {
            const candidate = await waitForOperation(
              findConflict(client, projectId, operation.body.chapter_number, signal),
              signal
            );
            if (candidate !== null) {
              const checked = RuleResourceSchema.parse(candidate);
              if (
                checked.project_id.toLowerCase() !== projectId ||
                checked.chapter_number !== operation.body.chapter_number
              )
                throw new RuleCreateControllerError("冲突查询返回了其他项目或章节");
              conflictRule = checked;
            }
          } catch (failure: unknown) {
            conflictRefreshError = failure;
          } finally {
            clearTimeout(timer);
          }
          if (!valid()) return undefined;
          active = null;
          publish({
            kind: "editing",
            form,
            error,
            baseline: Object.freeze({ operation, error }),
            conflictRule,
            conflictRefreshError
          });
        } else {
          active = null;
          if (isKnownFailure(error))
            publish({
              kind: "editing",
              form,
              error,
              baseline: Object.freeze({ operation, error }),
              conflictRule: null,
              conflictRefreshError: null
            });
          else publish({ kind: "settlement_pending", form, operation, error });
        }
        return undefined;
      }
      if (!valid()) return undefined;
      let refreshError: unknown = null;
      const deadline = new AbortController();
      const timer = setTimeout(() => {
        deadline.abort(new Error("Rule 列表刷新超时"));
      }, RULE_CREATE_REFRESH_TIMEOUT_MS);
      const signal = AbortSignal.any([abort.signal, deadline.signal]);
      try {
        await waitForOperation(refresh(client, projectId, signal), signal);
      } catch (error: unknown) {
        refreshError = error;
      } finally {
        clearTimeout(timer);
      }
      if (!valid()) return undefined;
      active = null;
      publish({
        kind: "succeeded",
        form,
        operation,
        rule,
        writerUnavailable: rule.detailed_outline.trim() === "",
        refreshError
      });
      return rule;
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
      if (state.kind !== "editing") throw new RuleCreateControllerError("未结算的创建表单必须冻结");
      const sameChapter = form.chapter_number === state.form.chapter_number;
      publish({
        ...state,
        form: Object.freeze({ ...form }),
        error: null,
        conflictRule: sameChapter ? state.conflictRule : null,
        conflictRefreshError: sameChapter ? state.conflictRefreshError : null
      });
    },
    submit() {
      ensureActive();
      if (active !== null) return active.promise;
      if (state.kind !== "editing") return Promise.resolve(undefined);
      const form = state.form;
      let body: RuleCreateRequest;
      try {
        body = ruleCreateBodyFromForm(form);
      } catch (error: unknown) {
        publish({ ...state, error });
        return Promise.resolve(undefined);
      }
      if (state.baseline !== null && equalOperationJson(body, state.baseline.operation.body)) {
        publish({ ...state, error: state.baseline.error });
        return Promise.resolve(undefined);
      }
      const key = createKey();
      if (!key.startsWith("rule.create:")) throw new RuleCreateControllerError("Rule 创建 key scope 错误");
      const operation = Object.freeze({
        projectId,
        body,
        identity: Object.freeze({ idempotencyKey: key, traceId: createTraceId() })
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
    startNew() {
      ensureActive();
      if (state.kind !== "succeeded") throw new RuleCreateControllerError("只有已确认成功后才能开始新建");
      publish({
        kind: "editing",
        form: emptyRuleCreateForm(),
        error: null,
        baseline: null,
        conflictRule: null,
        conflictRefreshError: null
      });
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
