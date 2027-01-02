/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：持有章节创建请求身份、规则断言与未知结果的显式恢复。
 */

import { requestTimeout } from "../../api/request-timeout.ts";
import { createUuidV7, UuidSchema, type ChapterResource, type RuleResource } from "@narrative-maestro/shared";
import type { QueryClient } from "@tanstack/react-query";

import { chapterProjectMissing, reportMissingChapterProject } from "../../api/chapter-project.ts";
import { ApiError, type OperationIdentity } from "../../api/client.ts";
import { missingProjectError, type KnownApiErrorPresentation } from "../../api/errors.ts";
import { createIdempotencyKey, type IdempotencyKey } from "../../api/idempotency.ts";
import {
  classifyIdempotentWriteFailure,
  equalOperationJson,
  waitForOperation,
  waitForWriteOperation,
  WriteDispatch
} from "../../api/operation-utils.ts";
import { projectCreateOwners } from "../../api/project-create-owner.ts";
import { invalidateChapterList, invalidateRuleLists } from "../../api/query-cache.ts";
import {
  isRetiredSessionQueryClient,
  subscribeSessionQueryClientRetirement
} from "../../api/session-query-client.ts";
import {
  ChapterCreateBodySchema,
  submitChapterCreate,
  validateChapterCreateResponse,
  type ChapterCreateBody
} from "./create-api.ts";

export interface ChapterCreateForm {
  readonly chapter_number: string;
  readonly title: string;
  readonly rule_id: string | null;
}

export type ReadChapterRules = () => readonly Readonly<RuleResource>[] | undefined;

export interface FrozenChapterCreateOperation {
  readonly projectId: string;
  readonly body: ChapterCreateBody;
  readonly identity: Readonly<{ idempotencyKey: IdempotencyKey; traceId: string }>;
  readonly ruleRevision: number | null;
  readonly writerUnavailable: boolean;
}

export class ChapterCreateInputError extends Error {
  override readonly name: string = "ChapterCreateInputError";
}
export class ChapterCreateAuthorityError extends ChapterCreateInputError {
  override readonly name = "ChapterCreateAuthorityError";
}
export class ChapterCreateControllerError extends Error {
  override readonly name = "ChapterCreateControllerError";
}

type FailureBaseline = Readonly<{ operation: FrozenChapterCreateOperation; error: ApiError }>;
export type ChapterCreateState =
  | Readonly<{
      kind: "editing";
      form: ChapterCreateForm;
      error: unknown;
      baseline: FailureBaseline | null;
      refreshError: unknown;
    }>
  | Readonly<{
      kind: "submitting";
      form: ChapterCreateForm;
      operation: FrozenChapterCreateOperation;
      refreshing: boolean;
    }>
  | Readonly<{
      kind: "settlement_pending";
      form: ChapterCreateForm;
      operation: FrozenChapterCreateOperation;
      error: unknown;
    }>
  | Readonly<{
      kind: "succeeded";
      form: ChapterCreateForm;
      operation: FrozenChapterCreateOperation;
      chapter: Readonly<ChapterResource>;
      refreshError: unknown;
    }>;

export function chapterCreateMissingProject(
  state: ChapterCreateState | null
): KnownApiErrorPresentation | null {
  if (state?.kind !== "editing" && state?.kind !== "succeeded") return null;
  return (
    (state.kind === "editing" ? missingProjectError(state.baseline?.error) : null) ??
    missingProjectError(state.refreshError)
  );
}

export interface ChapterCreateController {
  readonly projectId: string;
  readonly getSnapshot: () => ChapterCreateState;
  readonly getHandoff: () => ChapterCreateState | undefined;
  readonly subscribe: (listener: () => void) => () => void;
  readonly setForm: (form: ChapterCreateForm) => void;
  readonly selectRule: (ruleId: string | null) => void;
  readonly submit: (readRules?: ReadChapterRules) => Promise<Readonly<ChapterResource> | undefined>;
  readonly continueCreate: () => Promise<Readonly<ChapterResource> | undefined>;
  readonly retryRefresh: () => Promise<Readonly<ChapterResource> | undefined>;
  readonly startNew: () => void;
  readonly dispose: () => void;
}

export interface ChapterCreateDependencies {
  readonly execute?: (
    projectId: string,
    body: ChapterCreateBody,
    identity: OperationIdentity,
    assertActive: () => void
  ) => Promise<Readonly<ChapterResource>>;
  readonly createKey?: () => IdempotencyKey;
  readonly createTraceId?: () => string;
  readonly refreshChapters?: (client: QueryClient, projectId: string, signal: AbortSignal) => Promise<void>;
  readonly refreshRules?: (client: QueryClient, projectId: string, signal: AbortSignal) => Promise<void>;
}

const REFRESH_TIMEOUT_MS = 30_000;

export function emptyChapterCreateForm(): ChapterCreateForm {
  return Object.freeze({ chapter_number: "", title: "", rule_id: null });
}

export function chapterCreateNumber(value: string): number | null {
  if (!/^[1-9][0-9]*$/u.test(value)) return null;
  const number = Number(value);
  return Number.isSafeInteger(number) && number <= 100_000 ? number : null;
}

function selectedRule(
  form: ChapterCreateForm,
  projectId: string,
  number: number,
  readRules: ReadChapterRules | undefined
): Readonly<RuleResource> | undefined {
  if (form.rule_id === null) return undefined;
  const rows = readRules?.();
  const candidates = rows?.filter((rule) => rule.id.toLowerCase() === form.rule_id?.toLowerCase());
  const rule = candidates?.length === 1 ? candidates[0] : undefined;
  if (
    !rule ||
    !UuidSchema.safeParse(rule.id).success ||
    !UuidSchema.safeParse(rule.volume_id).success ||
    rule.project_id.toLowerCase() !== projectId ||
    rule.chapter_number !== number ||
    !Number.isInteger(rule.revision) ||
    rule.revision < 1 ||
    rule.revision > 2_147_483_647 ||
    typeof rule.detailed_outline !== "string"
  )
    throw new ChapterCreateAuthorityError("这份安排与当前章节不符，请重新选择。");
  return rule;
}

export function chapterCreateBodyFromForm(
  form: ChapterCreateForm,
  projectId: string,
  readRules?: ReadChapterRules
): Readonly<{ body: ChapterCreateBody; ruleRevision: number | null; writerUnavailable: boolean }> {
  const number = chapterCreateNumber(form.chapter_number);
  if (number === null) throw new ChapterCreateInputError("章节号必须是 1 至 100000 的整数。");
  const rule = selectedRule(form, projectId, number, readRules);
  const parsed = ChapterCreateBodySchema.safeParse({
    chapter_number: number,
    title: form.title,
    volume_id: rule?.volume_id.toLowerCase() ?? null,
    rule_id: rule?.id.toLowerCase() ?? null
  });
  if (!parsed.success) throw new ChapterCreateInputError("请填写 1 至 120 字的章节标题。");
  return Object.freeze({
    body: Object.freeze(parsed.data),
    ruleRevision: rule?.revision ?? null,
    writerUnavailable: !rule || rule.detailed_outline.trim() === ""
  });
}

export function createChapterCreateController(
  projectId: string,
  client: QueryClient,
  dependencies: ChapterCreateDependencies = {},
  restored?: ChapterCreateState
): ChapterCreateController {
  if (!UuidSchema.safeParse(projectId).success || projectId !== projectId.toLowerCase())
    throw new ChapterCreateControllerError("项目 ID 必须是规范 UUID");
  const restoredOperation = restored?.kind === "editing" ? restored.baseline?.operation : restored?.operation;
  if (
    (restoredOperation !== undefined && restoredOperation.projectId !== projectId) ||
    (restored?.kind === "succeeded" && restored.chapter.project_id.toLowerCase() !== projectId)
  )
    throw new ChapterCreateControllerError("章节创建交接不属于当前项目");
  const execute = dependencies.execute ?? submitChapterCreate;
  const createKey = dependencies.createKey ?? (() => createIdempotencyKey("chapter.create"));
  const createTraceId = dependencies.createTraceId ?? createUuidV7;
  const refreshChapters = dependencies.refreshChapters ?? invalidateChapterList;
  const refreshRules = dependencies.refreshRules ?? invalidateRuleLists;
  let state: ChapterCreateState =
    restored ??
    Object.freeze({
      kind: "editing",
      form: emptyChapterCreateForm(),
      error: null,
      baseline: null,
      refreshError: null
    });
  let retired = false;
  let disposed = false;
  const listeners = new Set<() => void>();
  interface Attempt {
    dispatch: WriteDispatch;
    editing: Extract<ChapterCreateState, { kind: "editing" }> | null;
    abort: AbortController;
    promise: Promise<Readonly<ChapterResource> | undefined>;
    confirmed?: Readonly<ChapterResource>;
    failure?: ApiError;
  }
  let active: Attempt | null = null;
  const publish = (next: ChapterCreateState): void => {
    state = Object.freeze(next);
    for (const listener of [...listeners]) listener();
  };
  const ensureActive = (): void => {
    if (retired || isRetiredSessionQueryClient(client))
      throw new ChapterCreateControllerError("章节创建控制器已退休");
  };

  function run(
    operation: FrozenChapterCreateOperation,
    form: ChapterCreateForm,
    readRules?: ReadChapterRules,
    knownFailure?: ApiError
  ): Promise<Readonly<ChapterResource> | undefined> {
    if (active !== null) return active.promise;
    ensureActive();
    const wasPending = state.kind === "settlement_pending";
    const abort = new AbortController();
    let settle: ((value: Readonly<ChapterResource> | undefined) => void) | undefined;
    const promise = new Promise<Readonly<ChapterResource> | undefined>((resolve) => {
      settle = resolve;
    });
    const attempt: Attempt = {
      abort,
      promise,
      dispatch: new WriteDispatch(),
      editing: state.kind === "editing" ? state : null
    };
    active = attempt;
    const valid = (): boolean =>
      active === attempt && !retired && !isRetiredSessionQueryClient(client) && !abort.signal.aborted;
    const assertActive = (): void => {
      if (!valid()) throw new DOMException("章节创建已停止等待", "AbortError");
      // 规则可以不选，但项目必须仍可访问。CSRF 完成到真正发送之间不能等 React 卸载。
      const missing = chapterProjectMissing(client, projectId);
      if (missing) throw new ChapterCreateAuthorityError(missing.message);
      // 首次发送前反复读取当前 selector；unknown replay 必须保留原断言，不能替换为新规则。
      if (!wasPending && operation.body.rule_id !== null) {
        const current = chapterCreateBodyFromForm(form, projectId, readRules);
        if (
          !equalOperationJson(current.body, operation.body) ||
          current.ruleRevision !== operation.ruleRevision ||
          current.writerUnavailable !== operation.writerUnavailable
        )
          throw new ChapterCreateAuthorityError("所选安排已更新，请重新选择。");
      }
    };
    const refresh = async (kind: "chapters" | "rules"): Promise<unknown> => {
      const deadline = new AbortController();
      const timer = setTimeout(() => {
        deadline.abort(requestTimeout(new Error("列表刷新超时")));
      }, REFRESH_TIMEOUT_MS);
      const signal = AbortSignal.any([abort.signal, deadline.signal]);
      try {
        await waitForOperation(
          (kind === "chapters" ? refreshChapters : refreshRules)(client, projectId, signal),
          signal
        );
        return null;
      } catch (error: unknown) {
        return error;
      } finally {
        clearTimeout(timer);
      }
    };
    const settleFailure = async (error: ApiError): Promise<undefined> => {
      attempt.failure = error;
      if (error.errorCode === "project.not_found") reportMissingChapterProject(client, projectId, error);
      publish({ kind: "submitting", form, operation, refreshing: true });
      const refreshError =
        error.errorCode === "chapter.number_conflict"
          ? await refresh("chapters")
          : error.errorCode === "rule.not_found" || error.errorCode === "volume.not_found"
            ? await refresh("rules")
            : null;
      if (valid()) {
        active = null;
        publish({
          kind: "editing",
          form,
          error,
          baseline: Object.freeze({ operation, error }),
          refreshError
        });
      }
      return undefined;
    };
    const task = async (): Promise<Readonly<ChapterResource> | undefined> => {
      if (knownFailure) return settleFailure(knownFailure);
      publish({ kind: "submitting", form, operation, refreshing: false });
      let chapter: Readonly<ChapterResource>;
      try {
        const result = await waitForWriteOperation(
          (signal, assertWriteActive) =>
            execute(projectId, operation.body, { ...operation.identity, signal }, assertWriteActive),
          abort.signal,
          assertActive,
          attempt.dispatch
        );
        chapter = validateChapterCreateResponse(result, projectId, operation.body);
      } catch (error: unknown) {
        if (!valid()) return undefined;
        const failure =
          error instanceof ChapterCreateAuthorityError && !wasPending
            ? "rejected"
            : classifyIdempotentWriteFailure(
                error,
                wasPending,
                ["chapter.number_conflict", "rule.not_found", "volume.not_found", "project.not_found"],
                attempt.dispatch
              );
        if (failure === "settled" && error instanceof ApiError) return settleFailure(error);
        active = null;
        if (failure === "unknown") publish({ kind: "settlement_pending", form, operation, error });
        else
          publish({
            kind: "editing",
            form,
            error,
            baseline: attempt.editing?.baseline ?? null,
            refreshError: null
          });
        return undefined;
      }
      if (!valid()) return undefined;
      attempt.confirmed = chapter;
      const refreshError = await refresh("chapters");
      if (!valid()) return undefined;
      active = null;
      publish({ kind: "succeeded", form, operation, chapter, refreshError });
      return chapter;
    };
    void task().then(
      (value) => {
        if (active === attempt) active = null;
        settle?.(value);
      },
      (error: unknown) => {
        if (valid()) {
          active = null;
          if (attempt.confirmed)
            publish({ kind: "succeeded", form, operation, chapter: attempt.confirmed, refreshError: error });
          else if (attempt.editing && !attempt.dispatch.mayHaveWritten)
            publish({ ...attempt.editing, error });
          else publish({ kind: "settlement_pending", form, operation, error });
        }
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
    projectId,
    getSnapshot: () => state,
    getHandoff() {
      // 路由资源已不可访问，已结算的旧操作不能在下次权威读成功后再触发 404 或导航。
      if (
        chapterCreateMissingProject(state) ||
        (chapterProjectMissing(client, projectId) &&
          (state.kind === "succeeded" || active?.confirmed || active?.failure))
      )
        return undefined;
      if (state.kind === "editing" && state.baseline !== null) return state;
      if (state.kind === "settlement_pending" || state.kind === "succeeded") return state;
      if (state.kind !== "submitting") return undefined;
      if (active?.confirmed)
        return {
          ...state,
          kind: "succeeded",
          chapter: active.confirmed,
          refreshError: new Error("章节列表读取已中断")
        };
      if (active?.failure)
        return {
          kind: "editing",
          form: state.form,
          error: active.failure,
          baseline: { operation: state.operation, error: active.failure },
          refreshError: new Error("列表读取已中断")
        };
      if (active?.editing && !active.dispatch.mayHaveWritten) return active.editing;
      return { ...state, kind: "settlement_pending", error: null };
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    setForm(form) {
      ensureActive();
      if (state.kind !== "editing") throw new ChapterCreateControllerError("未结算的创建表单必须冻结");
      const sameChapter = form.chapter_number === state.form.chapter_number;
      publish({
        ...state,
        // 章节号变化不能把已选规则悄悄替换为默认卷；只能由 selectRule 显式修改断言。
        form: Object.freeze({ ...form, rule_id: state.form.rule_id }),
        error: null,
        refreshError: sameChapter ? state.refreshError : null
      });
    },
    selectRule(ruleId) {
      ensureActive();
      if (state.kind !== "editing") throw new ChapterCreateControllerError("未结算的创建表单必须冻结");
      if (ruleId !== null && !UuidSchema.safeParse(ruleId).success)
        throw new ChapterCreateInputError("这份安排已不可用，请重新选择。");
      publish({
        ...state,
        form: Object.freeze({ ...state.form, rule_id: ruleId?.toLowerCase() ?? null }),
        error: null
      });
    },
    submit(readRules) {
      ensureActive();
      if (active !== null) return active.promise;
      if (state.kind !== "editing") return Promise.resolve(undefined);
      const form = state.form;
      let prepared: ReturnType<typeof chapterCreateBodyFromForm>;
      try {
        prepared = chapterCreateBodyFromForm(form, projectId, readRules);
      } catch (error: unknown) {
        publish({ ...state, error });
        return Promise.resolve(undefined);
      }
      if (state.baseline !== null && equalOperationJson(prepared.body, state.baseline.operation.body)) {
        publish({ ...state, error: state.baseline.error });
        return Promise.resolve(undefined);
      }
      const key = createKey();
      if (!key.startsWith("chapter.create:"))
        throw new ChapterCreateControllerError("章节创建 key scope 错误");
      const operation = Object.freeze({
        projectId,
        body: prepared.body,
        identity: Object.freeze({ idempotencyKey: key, traceId: createTraceId() }),
        ruleRevision: prepared.ruleRevision,
        writerUnavailable: prepared.writerUnavailable
      });
      return run(operation, form, readRules);
    },
    continueCreate() {
      ensureActive();
      if (active !== null) return active.promise;
      return state.kind === "settlement_pending"
        ? run(state.operation, state.form)
        : Promise.resolve(undefined);
    },
    retryRefresh() {
      ensureActive();
      if (active !== null) return active.promise;
      if (state.kind !== "editing" || state.baseline === null || state.refreshError === null)
        return Promise.resolve(undefined);
      return run(state.baseline.operation, state.form, undefined, state.baseline.error);
    },
    startNew() {
      ensureActive();
      if (state.kind !== "succeeded") throw new ChapterCreateControllerError("只有已确认成功后才能开始新建");
      publish({
        kind: "editing",
        form: emptyChapterCreateForm(),
        error: null,
        baseline: null,
        refreshError: null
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

export const acquireChapterCreateOwner = projectCreateOwners(
  (projectId, client, restored?: ChapterCreateState) =>
    createChapterCreateController(projectId, client, {}, restored)
);
