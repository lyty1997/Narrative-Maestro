"use client";

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：持有 Project create 的冻结操作身份、结果未知对账与权威列表失效状态机。
 */

import { useMutation, useQueryClient, type QueryClient } from "@tanstack/react-query";
import {
  createUuidV7,
  type GuidanceLevel,
  type ProjectResource,
  type TemplateId
} from "@narrative-maestro/shared";
import { useCallback, useEffect, useRef, useState } from "react";

import { ApiClientContractError, ApiError, type OperationIdentity } from "../../api/client.ts";
import { createIdempotencyKey, type IdempotencyKey } from "../../api/idempotency.ts";
import { invalidateProjectList } from "../../api/query-cache.ts";
import { ProjectCreateFormSchema, submitProjectCreate, type ProjectCreateBody } from "./api.ts";

export const DEFAULT_PROJECT_CREATE_FORM: ProjectCreateBody = Object.freeze({
  title: "",
  template_id: "xuanhuan",
  guidance_level: "balanced",
  auto_advance: false
});

export interface FrozenProjectCreateOperation {
  readonly body: ProjectCreateBody;
  readonly identity: Readonly<OperationIdentity>;
}

export type ProjectCreateSettlementReason = "network_unknown" | "processing" | "retryable_gitea";

export class ProjectCreateInputError extends Error {
  override readonly name = "ProjectCreateInputError";
}

export class ProjectCreateControllerError extends Error {
  override readonly name = "ProjectCreateControllerError";
}

interface KnownFailureEvidence {
  readonly operation: FrozenProjectCreateOperation;
  readonly error: ApiError;
}

interface EditingProjectCreateState {
  readonly kind: "editing";
  readonly form: ProjectCreateBody;
  readonly error: ProjectCreateInputError | null;
  /** raw edit 期间仍保留 canonical 失败基线，避免等价 body 换新 identity。 */
  readonly knownFailure: Readonly<KnownFailureEvidence> | null;
}

interface SubmittingProjectCreateState {
  readonly kind: "submitting";
  readonly form: ProjectCreateBody;
  readonly operation: FrozenProjectCreateOperation;
}

interface SettlementPendingProjectCreateState {
  readonly kind: "settlement_pending";
  readonly form: ProjectCreateBody;
  readonly operation: FrozenProjectCreateOperation;
  readonly reason: ProjectCreateSettlementReason;
  readonly error: unknown;
}

interface KnownFailureProjectCreateState {
  readonly kind: "known_failure";
  readonly form: ProjectCreateBody;
  readonly operation: FrozenProjectCreateOperation;
  readonly error: ApiError;
}

interface FailedProjectCreateState {
  readonly kind: "failed";
  readonly form: ProjectCreateBody;
  readonly operation: FrozenProjectCreateOperation;
  readonly error: unknown;
}

interface SucceededProjectCreateState {
  readonly kind: "succeeded";
  readonly form: ProjectCreateBody;
  readonly operation: FrozenProjectCreateOperation;
  readonly project: Readonly<ProjectResource>;
  readonly refreshError: unknown;
}

export type ProjectCreateState =
  | EditingProjectCreateState
  | SubmittingProjectCreateState
  | SettlementPendingProjectCreateState
  | KnownFailureProjectCreateState
  | FailedProjectCreateState
  | SucceededProjectCreateState;

export interface ProjectCreateController {
  readonly state: ProjectCreateState;
  readonly setTitle: (title: string) => void;
  readonly setTemplateId: (templateId: TemplateId) => void;
  readonly setGuidanceLevel: (guidanceLevel: GuidanceLevel) => void;
  readonly setAutoAdvance: (autoAdvance: boolean) => void;
  readonly submit: () => Promise<Readonly<ProjectResource> | undefined>;
  readonly continueCreate: () => Promise<Readonly<ProjectResource> | undefined>;
}

type ProjectCreateExecutor = (
  body: ProjectCreateBody,
  identity: OperationIdentity
) => Promise<Readonly<ProjectResource>>;

export interface ProjectCreateControllerDependencies {
  readonly execute?: ProjectCreateExecutor;
  readonly createKey?: () => IdempotencyKey;
  readonly createTraceId?: () => string;
  readonly invalidateList?: (queryClient: QueryClient) => Promise<void>;
}

interface ActiveAttempt {
  readonly operation: FrozenProjectCreateOperation;
  readonly promise: Promise<Readonly<ProjectResource> | undefined>;
}

type ClassifiedProjectCreateFailure =
  | Readonly<{ kind: "settlement_pending"; reason: ProjectCreateSettlementReason }>
  | Readonly<{ kind: "known_failure"; error: ApiError }>
  | Readonly<{ kind: "failed" }>;

const POST_RESPONSE_CONTRACT_FAILURES = new Set([
  "unexpected_content_type",
  "malformed_json",
  "malformed_success_envelope",
  "malformed_error_envelope"
]);

function sameForm(left: ProjectCreateBody, right: ProjectCreateBody): boolean {
  return (
    left.title === right.title &&
    left.template_id === right.template_id &&
    left.guidance_level === right.guidance_level &&
    left.auto_advance === right.auto_advance
  );
}

function frozenBody(input: unknown): ProjectCreateBody {
  const result = ProjectCreateFormSchema.safeParse(input);
  if (!result.success) {
    throw new ProjectCreateInputError("请填写 1–80 字项目标题，并选择有效模板与引导档位。");
  }
  return Object.freeze(result.data);
}

function freezeProjectCreateOperationWithNewIdentity(
  body: ProjectCreateBody,
  createKey: () => IdempotencyKey,
  createTraceId: () => string
): FrozenProjectCreateOperation {
  return Object.freeze({
    body,
    identity: Object.freeze({
      idempotencyKey: createKey(),
      traceId: createTraceId()
    })
  });
}

export function freezeProjectCreateOperation(
  input: unknown,
  createKey: () => IdempotencyKey = () => createIdempotencyKey("project.create"),
  createTraceId: () => string = createUuidV7
): FrozenProjectCreateOperation {
  return freezeProjectCreateOperationWithNewIdentity(frozenBody(input), createKey, createTraceId);
}

function classifyFailure(error: unknown): ClassifiedProjectCreateFailure {
  if (error instanceof ApiError) {
    if (error.errorCode === "request.idempotency_in_progress") {
      return { kind: "settlement_pending", reason: "processing" };
    }
    if (error.errorCode === "gitea.unavailable") {
      return { kind: "settlement_pending", reason: "retryable_gitea" };
    }
    // system.unknown 既可能对应 failed_retryable，也可能对应 failed_final；现有错误封套不暴露该终态。
    // 客户端因此不能安全地产生新 identity，只能保守复用原 key，让服务端 replay/reclaim 作最终裁决。
    if (error.errorCode === "system.unknown") {
      return { kind: "settlement_pending", reason: "network_unknown" };
    }
    if (error.errorCode === "project.title_conflict" || error.errorCode === "template.not_found") {
      return { kind: "known_failure", error };
    }
    return { kind: "failed" };
  }
  if (error instanceof ApiClientContractError && !POST_RESPONSE_CONTRACT_FAILURES.has(error.reason)) {
    return { kind: "failed" };
  }
  // fetch 未取得 Response、abort 或响应损坏都不能证明服务端没有完成 create。
  return { kind: "settlement_pending", reason: "network_unknown" };
}

function isFormEditable(state: ProjectCreateState): boolean {
  return state.kind === "editing" || state.kind === "known_failure" || state.kind === "failed";
}

export function useProjectCreate(
  dependencies: ProjectCreateControllerDependencies = {}
): ProjectCreateController {
  const queryClient = useQueryClient();
  const execute = dependencies.execute ?? submitProjectCreate;
  const createKey = dependencies.createKey ?? (() => createIdempotencyKey("project.create"));
  const createTraceId = dependencies.createTraceId ?? createUuidV7;
  const invalidateList = dependencies.invalidateList ?? invalidateProjectList;
  const mutation = useMutation<Readonly<ProjectResource>, unknown, FrozenProjectCreateOperation>({
    mutationFn: (operation) => execute(operation.body, operation.identity),
    retry: false
  });
  const [state, setReactState] = useState<ProjectCreateState>({
    kind: "editing",
    form: DEFAULT_PROJECT_CREATE_FORM,
    error: null,
    knownFailure: null
  });
  const stateRef = useRef(state);
  const mountedRef = useRef(true);
  const activeAttemptRef = useRef<ActiveAttempt | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const publish = useCallback((nextState: ProjectCreateState): void => {
    stateRef.current = nextState;
    if (mountedRef.current) setReactState(nextState);
  }, []);

  const replaceForm = useCallback(
    (nextForm: ProjectCreateBody): void => {
      const current = stateRef.current;
      if (!isFormEditable(current)) {
        throw new ProjectCreateControllerError("Project create operation 未结算时表单必须保持冻结");
      }
      if (sameForm(current.form, nextForm)) return;
      const knownFailure =
        current.kind === "known_failure"
          ? Object.freeze({ operation: current.operation, error: current.error })
          : current.kind === "editing"
            ? current.knownFailure
            : null;
      const canonicalResult = ProjectCreateFormSchema.safeParse(nextForm);
      if (
        knownFailure !== null &&
        canonicalResult.success &&
        sameForm(canonicalResult.data, knownFailure.operation.body)
      ) {
        publish({
          kind: "known_failure",
          form: Object.freeze(nextForm),
          operation: knownFailure.operation,
          error: knownFailure.error
        });
        return;
      }
      publish({
        kind: "editing",
        form: Object.freeze(nextForm),
        error: null,
        knownFailure
      });
    },
    [publish]
  );

  const runAttempt = useCallback(
    (operation: FrozenProjectCreateOperation): Promise<Readonly<ProjectResource> | undefined> => {
      const active = activeAttemptRef.current;
      if (active !== null) return active.promise;

      publish({ kind: "submitting", form: operation.body, operation });
      const promise = (async (): Promise<Readonly<ProjectResource> | undefined> => {
        let project: Readonly<ProjectResource>;
        try {
          project = await mutation.mutateAsync(operation);
        } catch (error: unknown) {
          const failure = classifyFailure(error);
          if (failure.kind === "settlement_pending") {
            publish({
              kind: "settlement_pending",
              form: operation.body,
              operation,
              reason: failure.reason,
              error
            });
          } else if (failure.kind === "known_failure") {
            publish({
              kind: "known_failure",
              form: operation.body,
              operation,
              error: failure.error
            });
          } else {
            publish({ kind: "failed", form: operation.body, operation, error });
          }
          return undefined;
        }

        // create 的成功已由精确 ProjectResource 证明；列表刷新失败单独暴露，不能把已知成功降级成 unknown。
        let refreshError: unknown = null;
        try {
          await invalidateList(queryClient);
        } catch (error: unknown) {
          refreshError = error;
        }
        publish({ kind: "succeeded", form: operation.body, operation, project, refreshError });
        return project;
      })();

      activeAttemptRef.current = { operation, promise };
      const release = (): void => {
        if (activeAttemptRef.current?.promise === promise) activeAttemptRef.current = null;
      };
      void promise.then(release, release);
      return promise;
    },
    [invalidateList, mutation, publish, queryClient]
  );

  const submit = useCallback((): Promise<Readonly<ProjectResource> | undefined> => {
    const current = stateRef.current;
    const active = activeAttemptRef.current;
    if (current.kind === "submitting" && active !== null) return active.promise;
    if (current.kind === "settlement_pending" || current.kind === "known_failure") {
      return Promise.resolve(undefined);
    }
    if (current.kind === "succeeded") return Promise.resolve(current.project);

    let body: ProjectCreateBody;
    try {
      body = frozenBody(current.form);
    } catch (error: unknown) {
      const inputError =
        error instanceof ProjectCreateInputError
          ? error
          : new ProjectCreateInputError("项目表单未通过客户端校验。");
      publish({
        kind: "editing",
        form: current.form,
        error: inputError,
        knownFailure: current.kind === "editing" ? current.knownFailure : null
      });
      return Promise.resolve(undefined);
    }

    const knownFailure = current.kind === "editing" ? current.knownFailure : null;
    if (knownFailure !== null && sameForm(body, knownFailure.operation.body)) {
      publish({
        kind: "known_failure",
        form: knownFailure.operation.body,
        operation: knownFailure.operation,
        error: knownFailure.error
      });
      return Promise.resolve(undefined);
    }

    // canonical body 与失败基线完成比较后才分配 identity，raw edit 本身不代表新操作。
    const operation = freezeProjectCreateOperationWithNewIdentity(body, createKey, createTraceId);
    return runAttempt(operation);
  }, [createKey, createTraceId, publish, runAttempt]);

  const continueCreate = useCallback((): Promise<Readonly<ProjectResource> | undefined> => {
    const active = activeAttemptRef.current;
    if (active !== null) return active.promise;
    const current = stateRef.current;
    if (current.kind !== "settlement_pending") return Promise.resolve(undefined);
    return runAttempt(current.operation);
  }, [runAttempt]);

  return {
    state,
    setTitle: (title) => {
      replaceForm({ ...stateRef.current.form, title });
    },
    setTemplateId: (templateId) => {
      replaceForm({ ...stateRef.current.form, template_id: templateId });
    },
    setGuidanceLevel: (guidanceLevel) => {
      replaceForm({ ...stateRef.current.form, guidance_level: guidanceLevel });
    },
    setAutoAdvance: (autoAdvance) => {
      replaceForm({ ...stateRef.current.form, auto_advance: autoAdvance });
    },
    submit,
    continueCreate
  };
}
