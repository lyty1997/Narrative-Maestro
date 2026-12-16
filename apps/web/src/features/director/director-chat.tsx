"use client";

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：装配 Director 权威历史、共享发送控制器与可访问的灵感对话页面。
 */

import { DirectorMessageCreateRequestSchema } from "@narrative-maestro/shared";
import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import * as React from "react";
import { useCallback, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from "react";

import { presentApiError, shortenErrorReference } from "../../api/errors.ts";
import type { IdempotencyKey } from "../../api/idempotency.ts";
import { qk } from "../../api/query-keys.ts";
import { isRetiredSessionQueryClient } from "../../api/session-query-client.ts";
import { useLocalQueryValue } from "../../api/use-local-query-value.ts";
import { DirectorDestination } from "../cli/director-destination.tsx";
import { useWorkspaceProject } from "../workspace/project-context.tsx";
import {
  canContinueDirectorTurn,
  canSendDirectorTurn,
  canStartExplicitDirectorTurn,
  hasUnownedPendingDirectorMessage,
  selectDirectorStageReadiness,
  visibleDirectorTurns,
  type DirectorStageReadiness
} from "./chat-model.ts";
import { DirectorHistoryViewport } from "./history-viewport.tsx";
import {
  EMPTY_DIRECTOR_TURN_SNAPSHOT,
  type DirectorTurnController,
  type DirectorTurnSnapshot,
  type RetainedDirectorTurn
} from "./turn-controller.ts";
import { createProjectDirectorTurnController } from "./turn-ports.ts";
import type { DirectorTurnState } from "./turn-reconciler.ts";
import { useDirectorHistory, type DirectorHistoryQuery } from "./use-director-history.ts";
import styles from "./director-chat.module.css";

interface ControllerBinding {
  readonly client: QueryClient;
  readonly projectId: string;
  readonly controller: DirectorTurnController;
}

interface DirectorDraft {
  readonly value: string;
  /** 只用于判断某次确认能否清除当前输入；请求身份仍由 turn owner 持有。 */
  readonly submitted: { readonly key: IdempotencyKey; readonly original: string } | null;
}

interface DirectorDraftControl {
  readonly value: DirectorDraft | undefined;
  readonly update: (reducer: (current: DirectorDraft | undefined) => DirectorDraft) => void;
}

const EMPTY_DRAFT: DirectorDraft = Object.freeze({ value: "", submitted: null });

/** 草稿只属于当前 session 和项目；空值也是用户可能主动清除过的状态。 */
function useSessionDirectorDraft(projectId: string): DirectorDraftControl {
  const client = useQueryClient();
  const key = useMemo(() => qk.directorInput(projectId), [projectId]);
  const value = useLocalQueryValue<DirectorDraft | undefined>(key, undefined);
  const update = useCallback(
    (reducer: (current: DirectorDraft | undefined) => DirectorDraft): void => {
      if (isRetiredSessionQueryClient(client)) return;
      const cache = client.getQueryCache();
      const query = cache.build<DirectorDraft>(client, { queryKey: key, gcTime: Infinity });
      if (isRetiredSessionQueryClient(client) || cache.get(query.queryHash) !== query) return;
      const next = reducer(query.state.data);
      if (!isRetiredSessionQueryClient(client) && cache.get(query.queryHash) === query) query.setData(next);
    },
    [client, key]
  );
  return useMemo(() => ({ value, update }), [value, update]);
}

const emptySnapshot = (): DirectorTurnSnapshot => EMPTY_DIRECTOR_TURN_SNAPSHOT;
const noSubscription = (): (() => void) => () => undefined;

/** 租约只在提交后的 effect 获得；StrictMode 重放或项目切换会释放对应旧租约。 */
function useProjectTurn(projectId: string): {
  readonly controller: DirectorTurnController | null;
  readonly snapshot: DirectorTurnSnapshot;
} {
  const client = useQueryClient();
  const [binding, setBinding] = useState<ControllerBinding | null>(null);
  useEffect(() => {
    const controller = createProjectDirectorTurnController(client, projectId);
    setBinding({ client, projectId, controller });
    return () => {
      void controller.dispose().catch(() => undefined);
    };
  }, [client, projectId]);
  const controller =
    binding?.client === client && binding.projectId === projectId ? binding.controller : null;
  const subscribe = useCallback(
    (listener: () => void) => (controller ? controller.subscribe(listener) : noSubscription()),
    [controller]
  );
  const read = useCallback(() => controller?.getSnapshot() ?? emptySnapshot(), [controller]);
  const snapshot = useSyncExternalStore(subscribe, read, emptySnapshot);
  return { controller, snapshot };
}

function turnDescription(turn: DirectorTurnState): string {
  switch (turn.status) {
    case "optimistic":
      return "正在发送，等待服务端确认";
    case "pending_reply":
      return "消息已送达，等待 Director 回复";
    case "processing":
      return turn.view.kind === "pending_reply" ? "消息已送达，正在核对回复" : "正在核对发送结果";
    case "retryable":
      return "本轮尚未结算，可按原内容继续";
    case "outcome_unknown":
      return "发送结果尚未确认，服务端可能仍在处理";
    case "succeeded":
      return turn.settlement === null ? "消息对已出现，发送结果仍待确认" : "本轮已完成";
    case "failed_final":
      return "本轮发送未成功";
    case "conflict":
      return "消息证据发生冲突，请保留内容并刷新历史";
    default:
      return "回合状态无法识别，请刷新后重试";
  }
}

function ErrorDetails({ error }: Readonly<{ error: unknown }>): React.ReactElement {
  const presentation = presentApiError(error);
  return (
    <span>
      {presentation.message}
      {presentation.kind === "api_error" ? `（${presentation.errorCode}）` : null}
      {presentation.references.map((reference) => (
        <span className={styles["reference"]} key={reference.kind}>
          {reference.label} {reference.shortId}
        </span>
      ))}
    </span>
  );
}

export interface DirectorChatViewProps {
  readonly localCli?: boolean;
  readonly projectId: string;
  readonly projectStatus: unknown;
  readonly history: DirectorHistoryQuery;
  readonly controller: DirectorTurnController | null;
  readonly snapshot: DirectorTurnSnapshot;
  readonly draftControl?: DirectorDraftControl;
  /** #171 可在同一页面消费只读状态，阶段命令不由本页面创建。 */
  readonly stageSlot?: (readiness: DirectorStageReadiness) => React.ReactNode;
}

export function DirectorChatView({
  localCli = false,
  projectId,
  projectStatus,
  history,
  controller,
  snapshot,
  draftControl,
  stageSlot
}: Readonly<DirectorChatViewProps>): React.ReactElement {
  const [localDraft, setLocalDraft] = useState<DirectorDraft | undefined>(undefined);
  const draftState = draftControl ? draftControl.value : localDraft;
  const draft = draftState?.value ?? "";
  const updateDraft = useCallback(
    (reducer: (current: DirectorDraft | undefined) => DirectorDraft): void => {
      if (draftControl) draftControl.update(reducer);
      else setLocalDraft(reducer);
    },
    [draftControl]
  );
  const [inputError, setInputError] = useState<string | null>(null);
  const [commandError, setCommandError] = useState<unknown>(null);
  const inputId = useId();
  const helpId = useId();
  const titleId = useId();
  const mounted = useRef(false);
  const turns = visibleDirectorTurns(snapshot);
  const projection = history.history;
  const selectedReadiness = selectDirectorStageReadiness(projection, snapshot);
  const readiness =
    history.error || controller === null
      ? { hasSuccessfulPair: false, mainTurnPending: true }
      : selectedReadiness;
  const allowed =
    projectStatus === "INSPIRATION" && controller !== null && projection !== undefined && !history.error;
  const validInput = DirectorMessageCreateRequestSchema.shape.content.safeParse(draft).success;
  // 其他页面的最新待回复消息不能由本地较早回合的终态代为结算。
  const unownedPending = hasUnownedPendingDirectorMessage(projection, snapshot);
  const explicitChoice =
    canStartExplicitDirectorTurn(snapshot) || (unownedPending && canSendDirectorTurn(snapshot));
  const ordinarySend = allowed && validInput && !unownedPending && canSendDirectorTurn(snapshot);
  const explicitSend = allowed && validInput && explicitChoice;

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    for (const { turn } of visibleDirectorTurns(snapshot)) {
      const key = turn.intent.key;
      // 历史只证明消息存在，不能证明它属于新 key；只有本轮同步结算能安全清除提交时的草稿。
      if (
        draftState?.submitted?.key === key &&
        turn.status !== "conflict" &&
        turn.settlement?.type === "sync_response" &&
        (turn.view.kind === "pending_reply" || turn.view.kind === "paired")
      ) {
        updateDraft((current) => {
          if (!current || current.submitted?.key !== key) return current ?? EMPTY_DRAFT;
          return {
            value: current.value === current.submitted.original ? "" : current.value,
            submitted: null
          };
        });
      } else if (turn.status === "failed_final" && draftState?.submitted?.key === key) {
        updateDraft((current) =>
          current?.submitted?.key === key ? { ...current, submitted: null } : (current ?? EMPTY_DRAFT)
        );
      }
      if (
        turn === snapshot.turn &&
        draftState === undefined &&
        turn.settlement === null &&
        (turn.status === "retryable" || turn.status === "outcome_unknown" || turn.status === "succeeded")
      ) {
        updateDraft(
          (current) =>
            current ?? {
              value: turn.intent.body.content,
              submitted: { key, original: turn.intent.body.content }
            }
        );
      }
    }
  }, [snapshot, draftState, updateDraft]);

  function execute(operation: () => Promise<unknown>): void {
    setCommandError(null);
    try {
      void operation().catch((error: unknown) => {
        if (mounted.current) setCommandError(error);
      });
    } catch (error: unknown) {
      setCommandError(error);
    }
  }

  function send(explicit: boolean): void {
    if (!controller || !(explicit ? explicitSend : ordinarySend)) return;
    const value = draft;
    const parsed = DirectorMessageCreateRequestSchema.shape.content.safeParse(value);
    if (!parsed.success) {
      setInputError("请输入 1–4000 字有效内容。");
      return;
    }
    setInputError(null);
    execute(() => {
      const pending = explicit ? controller.startNewTurn(value) : controller.send(value);
      const turn = controller.getSnapshot().turn;
      if (turn?.intent.body.content === parsed.data) {
        updateDraft((current) => {
          const actual = current ?? EMPTY_DRAFT;
          return actual.value === value
            ? { ...actual, submitted: { key: turn.intent.key, original: value } }
            : actual;
        });
      }
      return pending;
    });
  }

  const messages = projection?.messages ?? [];
  const pairedUserIds = new Set<string>();
  for (const message of messages) {
    if (message.role !== "director") continue;
    const target = projection?.replyTarget(message.id);
    if (target?.kind === "paired") pairedUserIds.add(target.user.id);
  }
  const optimistic = turns.filter(
    ({ turn }) => turn.view.kind === "optimistic" && !projection?.messageById(turn.view.user.id)
  );
  const firstId = messages[0]?.id ?? optimistic[0]?.turn.view.user?.id;
  const lastId = optimistic.at(-1)?.turn.view.user?.id ?? messages.at(-1)?.id;

  const canUseCli = localCli && (projectStatus === "INSPIRATION" || projectStatus === "OUTLINE");
  const composer = (
    <form
      className={styles["composer"]}
      onSubmit={(event) => {
        event.preventDefault();
        send(false);
      }}
    >
      <label htmlFor={inputId}>你的想法</label>
      <textarea
        id={inputId}
        aria-describedby={helpId}
        aria-invalid={inputError ? "true" : undefined}
        maxLength={4000}
        placeholder="写下你的故事灵感……"
        rows={3}
        value={draft}
        onChange={(event) => {
          const value = event.currentTarget.value;
          updateDraft((current) => ({ ...(current ?? EMPTY_DRAFT), value }));
          setInputError(null);
        }}
      />
      <div className={styles["composerFooter"]}>
        <span id={helpId}>{inputError ?? "保留草稿，直到本轮发送得到服务端确认。"}</span>
        <div className={styles["composerActions"]}>
          {draft ? (
            <button
              type="button"
              onClick={() => {
                updateDraft(() => EMPTY_DRAFT);
              }}
            >
              清空草稿
            </button>
          ) : null}
          {explicitChoice ? (
            <button
              disabled={!explicitSend}
              type="button"
              onClick={() => {
                send(true);
              }}
            >
              作为新一轮发送
            </button>
          ) : null}
          <button className={styles["send"]} disabled={!ordinarySend} type="submit">
            发送消息 <span aria-hidden="true">↑</span>
          </button>
        </div>
      </div>
    </form>
  );
  return (
    <section className={styles["chat"]} aria-labelledby={titleId}>
      <header className={styles["header"]}>
        <div>
          <p className={styles["eyebrow"]}>DIRECTOR · INSPIRATION</p>
          <h2 id={titleId}>把灵感聊成故事</h2>
          <p>从人物、冲突或一个画面开始，和 Director 一起探索故事的方向。</p>
        </div>
        <div
          className={styles["stageSlot"]}
          data-director-stage-slot="true"
          data-has-successful-pair={readiness.hasSuccessfulPair}
          data-main-turn-pending={readiness.mainTurnPending}
        >
          {stageSlot?.(readiness)}
        </div>
      </header>

      {history.error ? (
        <div className={styles["notice"]} role="alert">
          <strong>历史读取失败</strong> <ErrorDetails error={history.error} />
          <button
            type="button"
            onClick={() => {
              execute(() => history.refetch());
            }}
          >
            重新读取历史
          </button>
        </div>
      ) : null}
      {snapshot.historyError || snapshot.projectRefreshError ? (
        <div className={styles["notice"]} role="alert">
          <strong>最新状态尚未读取成功。</strong>{" "}
          <ErrorDetails error={snapshot.historyError ?? snapshot.projectRefreshError} />
          <button
            disabled={snapshot.busy}
            type="button"
            onClick={() => {
              if (controller) execute(() => controller.refreshResources());
            }}
          >
            重新读取
          </button>
        </div>
      ) : null}

      <div className={styles["historyTools"]}>
        <span>对话记录</span>
        {!history.error && turns.some(({ turn }) => turn.status === "conflict") ? (
          <button
            disabled={history.isFetching}
            type="button"
            onClick={() => {
              execute(() => history.refetch());
            }}
          >
            重新读取历史
          </button>
        ) : null}
        {history.hasNextPage ? (
          <button
            disabled={history.isFetchingNextPage}
            type="button"
            onClick={() => {
              execute(() => history.loadOlder());
            }}
          >
            {history.isFetchingNextPage ? "正在加载…" : "加载更早消息"}
          </button>
        ) : null}
      </div>
      <DirectorHistoryViewport
        projectId={projectId}
        firstMessageId={firstId}
        lastMessageId={lastId}
        className={styles["viewport"] ?? ""}
      >
        {history.isPending && !projection ? (
          <p className={styles["empty"]} role="status">
            正在读取对话记录…
          </p>
        ) : !history.error && messages.length === 0 && optimistic.length === 0 ? (
          <div className={styles["empty"]}>
            <span aria-hidden="true">✦</span>
            <strong>故事从这里开始</strong>
            <p>写下一个想法，无论它是一句话还是一个尚未成形的世界。</p>
          </div>
        ) : null}
        <ol className={styles["messages"]} aria-label="按时间顺序排列的对话记录">
          {messages.map((message) => (
            <li
              className={styles["message"]}
              data-role={message.role}
              data-message-id={message.id}
              key={message.id}
            >
              <div className={styles["messageMeta"]}>
                <strong>
                  {message.role === "user"
                    ? "你"
                    : !localCli
                      ? "Director"
                      : projection?.origin(message.id)?.source === "external_cli"
                        ? "外部助手 · Director"
                        : projection?.origin(message.id)?.source === "platform"
                          ? "站内 Director"
                          : "Director"}
                </strong>
                {localCli &&
                message.role === "director" &&
                projection?.origin(message.id)?.executor === "codex_subagent" ? (
                  <span>助手申报由专职子代理回答</span>
                ) : null}
                {message.role === "user" && !pairedUserIds.has(message.id) ? (
                  <span>已送达 · 回复尚未确认</span>
                ) : null}
                {message.role === "director" && projection?.replyTarget(message.id)?.kind === "unresolved" ? (
                  <span>关联的提问尚未加载</span>
                ) : null}
              </div>
              <div className={styles["bubble"]}>{message.content}</div>
            </li>
          ))}
          {optimistic.map(({ turn }) =>
            turn.view.kind === "optimistic" ? (
              <li
                className={styles["message"]}
                data-role="user"
                data-message-id={turn.view.user.id}
                key={turn.intent.key}
              >
                <div className={styles["messageMeta"]}>
                  <strong>你</strong>
                  <span>等待确认</span>
                </div>
                <div className={styles["bubble"]}>{turn.view.user.content}</div>
              </li>
            ) : null
          )}
        </ol>
      </DirectorHistoryViewport>

      {snapshot.busy &&
      snapshot.turn &&
      ["optimistic", "processing", "pending_reply"].includes(snapshot.turn.status) ? (
        <p className={styles["typing"]} role="status">
          Director 正在处理本轮消息…
        </p>
      ) : null}

      {turns.map((item: RetainedDirectorTurn) => {
        const { turn, traceId, error } = item;
        const isCurrent = snapshot.turn === turn;
        const isSettledSuccess = turn.status === "succeeded" && turn.settlement !== null && !error;
        const canDetach =
          controller &&
          isCurrent &&
          snapshot.busy &&
          snapshot.activeRequest !== null &&
          (!snapshot.reconciling || (turn.settlement !== null && snapshot.activeRequest === "get"));
        if (isSettledSuccess && !canDetach) return null;
        return (
          <div className={styles["turnNotice"]} data-turn-status={turn.status} key={turn.intent.key}>
            <div role={turn.status === "conflict" || turn.status === "failed_final" ? "alert" : "status"}>
              <strong>{turnDescription(turn)}</strong>
              {canDetach && snapshot.activeRequest === "post" ? (
                <p>停止等待后，服务端可能仍在处理本轮消息。</p>
              ) : null}
              {canDetach && snapshot.activeRequest === "get" && turn.settlement !== null ? (
                <p>停止读取不会丢失已确认的结果。</p>
              ) : null}
              {turn.view.kind === "absent" ? <p>原内容：{turn.intent.body.content}</p> : null}
              {error ? (
                <p>
                  <ErrorDetails error={error} />
                </p>
              ) : null}
              <span className={styles["reference"]}>追踪编号 {shortenErrorReference(traceId)}</span>
            </div>
            {controller && canContinueDirectorTurn(turn) ? (
              <button
                disabled={snapshot.busy || snapshot.reconciling || snapshot.turn?.status === "conflict"}
                type="button"
                onClick={() => {
                  execute(() =>
                    isCurrent && turn.status === "retryable"
                      ? controller.retry()
                      : controller.continueReconciliation(turn.intent.key)
                  );
                }}
              >
                {turn.status === "retryable" ? "按原内容重试" : "继续对账"}
              </button>
            ) : null}
            {canDetach ? (
              <button
                type="button"
                onClick={() => {
                  controller.detach();
                }}
              >
                停止等待
              </button>
            ) : null}
          </div>
        );
      })}

      {projectStatus !== "INSPIRATION" ? (
        <p className={styles["readOnly"]} role="status">
          {canUseCli
            ? "在大纲阶段，请选择已授权的外部助手继续提问。"
            : "当前项目阶段不支持发送 Director 消息。"}
        </p>
      ) : null}
      {explicitChoice ? (
        <p className={styles["readOnly"]}>
          {unownedPending
            ? "最新消息仍可能收到回复；开始新一轮不会取消已有处理。"
            : "上一轮仍可能完成；发送新一轮会保留旧结果供继续对账。"}
        </p>
      ) : null}
      {commandError ? (
        <div className={styles["notice"]} role="alert">
          <ErrorDetails error={commandError} />
        </div>
      ) : null}
      {canUseCli ? (
        <DirectorDestination projectId={projectId} history={history}>
          {composer}
        </DirectorDestination>
      ) : (
        composer
      )}
    </section>
  );
}

export function InspirationChat({
  localCli = false,
  stageSlot
}: Pick<DirectorChatViewProps, "stageSlot" | "localCli">): React.ReactElement {
  const project = useWorkspaceProject();
  const { controller, snapshot } = useProjectTurn(project.id);
  const history = useDirectorHistory(project.id, snapshot, localCli);
  const draftControl = useSessionDirectorDraft(project.id);
  return (
    <DirectorChatView
      key={project.id}
      projectId={project.id}
      localCli={localCli}
      projectStatus={project.status}
      history={history}
      controller={controller}
      snapshot={snapshot}
      draftControl={draftControl}
      {...(stageSlot ? { stageSlot } : {})}
    />
  );
}
