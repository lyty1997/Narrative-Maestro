/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：持有 Rule 创建的冻结命令、未知结果对账与章节冲突查询。
 */
import { requestTimeout } from "../../api/request-timeout.ts";
import {
  createUuidV7,
  RuleCreateRequestSchema,
  RuleResourceSchema,
  UuidSchema,
  type RuleCreateRequest,
  type RuleResource
} from "@narrative-maestro/shared";
import type { QueryClient } from "@tanstack/react-query";

import { ApiError, type OperationIdentity } from "../../api/client.ts";
import { createIdempotencyKey, type IdempotencyKey } from "../../api/idempotency.ts";
import {
  classifyIdempotentWriteFailure,
  equalOperationJson,
  freezeOperationJson,
  parseFormJsonObject,
  waitForOperation,
  waitForWriteOperation,
  WriteDispatch
} from "../../api/operation-utils.ts";
import { invalidateRuleLists } from "../../api/query-cache.ts";
import { projectCreateOwners } from "../../api/project-create-owner.ts";
import {
  isRetiredSessionQueryClient,
  subscribeSessionQueryClientRetirement
} from "../../api/session-query-client.ts";
import { submitRuleCreate, validateRuleCreateResponse } from "./create-api.ts";
import { readFreshRuleChapter } from "./use-rule-list.ts";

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
  | Readonly<{
      kind: "submitting";
      form: RuleCreateForm;
      operation: FrozenRuleCreateOperation;
      readingConflict: boolean;
    }>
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
  readonly getHandoff: () => RuleCreateState | undefined;
  readonly confirmRefresh: (operation: FrozenRuleCreateOperation) => void;
  readonly subscribe: (listener: () => void) => () => void;
  readonly setForm: (form: RuleCreateForm) => void;
  readonly submit: () => Promise<RuleResource | undefined>;
  readonly continueCreate: () => Promise<RuleResource | undefined>;
  readonly retryConflictRead: () => Promise<RuleResource | undefined>;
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
    signal: AbortSignal,
    volumeId: string | null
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
  if (!/^[1-9][0-9]*$/u.test(form.chapter_number) || Number(form.chapter_number) > 100_000)
    throw new RuleCreateInputError("请填写 1 到 100000 之间的章号。");
  const result = RuleCreateRequestSchema.safeParse({
    chapter_number: Number(form.chapter_number),
    volume_id: form.volume_id === "" ? null : form.volume_id.toLowerCase(),
    detailed_outline: form.detailed_outline,
    writing_constraints: parseFormJsonObject(form.writing_constraints, "写作要求", RuleCreateInputError),
    hook_design: parseFormJsonObject(form.hook_design, "结尾安排", RuleCreateInputError)
  });
  if (!result.success) throw new RuleCreateInputError("请检查分卷、章号和本章安排。");
  freezeOperationJson(result.data);
  return result.data;
}

export function createRuleCreateController(
  projectId: string,
  client: QueryClient,
  dependencies: RuleCreateDependencies = {},
  restored?: RuleCreateState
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
  const findConflict: NonNullable<RuleCreateDependencies["findConflict"]> =
    dependencies.findConflict ??
    ((queryClient, id, chapterNumber, signal, volumeId) =>
      readFreshRuleChapter(queryClient, { projectId: id, chapterNumber, volumeId }, signal));
  let state: RuleCreateState =
    restored ??
    Object.freeze({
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
  interface Attempt {
    dispatch: WriteDispatch;
    editing: Extract<RuleCreateState, { kind: "editing" }> | null;
    abort: AbortController;
    promise: Promise<RuleResource | undefined>;
    confirmed?: RuleResource;
    conflict?: ApiError;
  }
  let active: Attempt | null = null;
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
    form: RuleCreateForm,
    knownConflict?: ApiError
  ): Promise<RuleResource | undefined> {
    if (active !== null) return active.promise;
    ensureActive();
    const wasPending = state.kind === "settlement_pending";
    const abort = new AbortController();
    let settle: ((value: RuleResource | undefined) => void) | undefined;
    const promise = new Promise<RuleResource | undefined>((resolve) => {
      settle = resolve;
    });
    const current: Attempt = {
      abort,
      promise,
      dispatch: new WriteDispatch(),
      editing: state.kind === "editing" ? state : null
    };
    active = current;
    const valid = (): boolean =>
      active === current && !retired && !isRetiredSessionQueryClient(client) && !abort.signal.aborted;
    const assertActive = (): void => {
      if (!valid()) throw new DOMException("Rule 创建已停止等待", "AbortError");
    };
    const readConflict = async (error: ApiError): Promise<undefined> => {
      current.conflict = error;
      publish({ kind: "submitting", form, operation, readingConflict: true });
      const deadline = new AbortController();
      const timer = setTimeout(() => {
        deadline.abort(requestTimeout(new Error("Rule 查询超时")));
      }, RULE_CREATE_REFRESH_TIMEOUT_MS);
      const signal = AbortSignal.any([abort.signal, deadline.signal]);
      let conflictRule: RuleResource | null = null;
      let conflictRefreshError: unknown = null;
      try {
        assertActive();
        const resolved = UuidSchema.optional().parse(error.params["volume_id"])?.toLowerCase();
        const volume = operation.body.volume_id ?? resolved ?? null;
        if (resolved !== undefined && volume !== resolved)
          throw new RuleCreateControllerError("冲突回执与选定的卷不一致");
        const candidate = await waitForOperation(
          findConflict(client, projectId, operation.body.chapter_number, signal, volume),
          signal
        );
        if (candidate === null) throw new RuleCreateControllerError("精确章节查询没有返回已有规则");
        const checked = RuleResourceSchema.parse(candidate);
        if (
          checked.project_id.toLowerCase() !== projectId ||
          (volume !== null && checked.volume_id.toLowerCase() !== volume) ||
          checked.chapter_number !== operation.body.chapter_number
        )
          throw new RuleCreateControllerError("冲突查询返回了其他项目或章节");
        conflictRule = checked;
      } catch (failure: unknown) {
        conflictRefreshError = failure;
      } finally {
        clearTimeout(timer);
      }
      if (valid()) {
        active = null;
        publish({
          kind: "editing",
          form,
          error,
          baseline: Object.freeze({ operation, error }),
          conflictRule,
          conflictRefreshError
        });
      }
      return undefined;
    };
    const task = async (): Promise<RuleResource | undefined> => {
      if (knownConflict) return readConflict(knownConflict);
      publish({ kind: "submitting", form, operation, readingConflict: false });
      let rule: RuleResource;
      try {
        assertActive();
        const result = await waitForWriteOperation(
          (signal, assertWriteActive) =>
            execute(projectId, operation.body, { ...operation.identity, signal }, assertWriteActive),
          abort.signal,
          assertActive,
          current.dispatch
        );
        rule = validateRuleCreateResponse(result, operation.projectId, operation.body);
      } catch (error: unknown) {
        if (!valid()) return undefined;
        const failure = classifyIdempotentWriteFailure(
          error,
          wasPending,
          ["rule.chapter_conflict", "project.not_found", "outline.not_found", "volume.not_found"],
          current.dispatch
        );
        if (failure === "settled" && error instanceof ApiError && error.errorCode === "rule.chapter_conflict")
          return readConflict(error);
        active = null;
        if (failure !== "unknown")
          publish({
            kind: "editing",
            form,
            error,
            baseline:
              failure === "settled"
                ? Object.freeze({ operation, error })
                : (current.editing?.baseline ?? null),
            conflictRule: null,
            conflictRefreshError: null
          });
        else publish({ kind: "settlement_pending", form, operation, error });
        return undefined;
      }
      if (!valid()) return undefined;
      current.confirmed = rule;
      let refreshError: unknown = null;
      const deadline = new AbortController();
      const timer = setTimeout(() => {
        deadline.abort(requestTimeout(new Error("Rule 列表刷新超时")));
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
  function retryConflictRead(): Promise<RuleResource | undefined> {
    ensureActive();
    if (active !== null) return active.promise;
    if (state.kind !== "editing") return Promise.resolve(undefined);
    const baseline = state.baseline;
    if (
      state.conflictRule !== null ||
      !(baseline?.error instanceof ApiError) ||
      baseline.error.errorCode !== "rule.chapter_conflict" ||
      state.form.volume_id.toLowerCase() !== (baseline.operation.body.volume_id ?? "") ||
      state.form.chapter_number !== String(baseline.operation.body.chapter_number)
    )
      return Promise.resolve(undefined);
    return run(baseline.operation, state.form, baseline.error);
  }
  return {
    getSnapshot: () => state,
    retryConflictRead,
    getHandoff() {
      if (state.kind === "editing" && state.conflictRefreshError !== null) return state;
      if (state.kind === "settlement_pending" || (state.kind === "succeeded" && state.refreshError !== null))
        return state;
      if (state.kind !== "submitting") return undefined;
      const rule = active?.confirmed;
      if (rule)
        return {
          ...state,
          kind: "succeeded",
          rule,
          writerUnavailable: rule.detailed_outline.trim() === "",
          refreshError: new Error("安排列表读取已中断")
        };
      const error = active?.conflict;
      if (error)
        return {
          kind: "editing",
          form: state.form,
          error,
          baseline: { operation: state.operation, error },
          conflictRule: null,
          conflictRefreshError: new Error("冲突规则读取已中断")
        };
      if (active?.editing && !active.dispatch.mayHaveWritten) return active.editing;
      return { ...state, kind: "settlement_pending", error: null };
    },
    confirmRefresh(operation) {
      if (
        !retired &&
        state.kind === "succeeded" &&
        state.operation === operation &&
        state.refreshError !== null
      )
        publish({ ...state, refreshError: null });
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    setForm(form) {
      ensureActive();
      if (state.kind !== "editing") throw new RuleCreateControllerError("未结算的创建表单必须冻结");
      const sameChapter =
        form.chapter_number === state.form.chapter_number &&
        form.volume_id.toLowerCase() === state.form.volume_id.toLowerCase();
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
        return retryConflictRead();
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

export const acquireRuleCreateOwner = projectCreateOwners((projectId, client, restored?: RuleCreateState) =>
  createRuleCreateController(projectId, client, {}, restored)
);
