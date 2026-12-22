"use client";

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：装配 Director 权威历史、共享发送控制器与可访问的灵感对话页面。
 */

import { DirectorMessageCreateRequestSchema } from "@narrative-maestro/shared";
import * as React from "react";
import { useCallback, useEffect, useId, useRef, useState } from "react";

import { presentApiError, shortenErrorReference } from "../../api/errors.ts";
import { ErrorReferences } from "../../ui/app-error-state.tsx";
import {
  EMPTY_DRAFT,
  useProjectTurn,
  useSessionDirectorDraft,
  useSettleDirectorInput,
  type DirectorDraft,
  type DirectorDraftControl
} from "./use-project-turn.ts";
import { DirectorDestination } from "../cli/director-destination.tsx";
import { answerLabel, nameNotice } from "../cli/byline.tsx";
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
  type DirectorTurnController,
  type DirectorTurnSnapshot,
  type RetainedDirectorTurn
} from "./turn-controller.ts";
import type { DirectorTurnState } from "./turn-reconciler.ts";
import { useDirectorHistory, type DirectorHistoryQuery } from "./use-director-history.ts";
import styles from "./director-chat.module.css";

function turnDescription(turn: DirectorTurnState): string {
  switch (turn.status) {
    case "optimistic":
      return "正在发送消息…";
    case "pending_reply":
      return "消息已送达，等待 Director 回复";
    case "processing":
      return turn.view.kind === "pending_reply" ? "消息已送达，正在核对回复" : "正在核对发送结果";
    case "retryable":
      return "这条消息还没发完，可以重试";
    case "outcome_unknown":
      return "还无法确认发送结果，Director 可能正在回复";
    case "succeeded":
      return turn.settlement === null ? "已看到回复，正在确认发送结果" : "本轮已完成";
    case "failed_final":
      return "本轮发送未成功";
    case "conflict":
      return "这条消息与对话记录不一致，请复制原文后刷新对话";
    default:
      return "无法确认对话进度，请刷新后重试";
  }
}

function ErrorDetails({ error }: Readonly<{ error: unknown }>): React.ReactElement {
  const presentation = presentApiError(error);
  return (
    <div>
      {presentation.message}
      <ErrorReferences references={presentation.references} />
    </div>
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

  useSettleDirectorInput(snapshot, draftState, updateDraft);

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
        <span id={helpId}>{inputError ?? "消息送达前，输入的内容会保留在这里。"}</span>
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
          <strong>对话记录加载失败</strong> <ErrorDetails error={history.error} />
          <button
            type="button"
            onClick={() => {
              execute(() => history.refetch());
            }}
          >
            刷新对话记录
          </button>
        </div>
      ) : null}
      {snapshot.historyError || snapshot.projectRefreshError ? (
        <div className={styles["notice"]} role="alert">
          <strong>暂时无法更新对话。</strong>{" "}
          <ErrorDetails error={snapshot.historyError ?? snapshot.projectRefreshError} />
          <button
            disabled={snapshot.busy}
            type="button"
            onClick={() => {
              if (controller) execute(() => controller.refreshResources());
            }}
          >
            刷新
          </button>
        </div>
      ) : null}

      <div className={styles["historyTools"]}>
        <span>对话记录</span>
        {localCli && messages.some((message) => projection?.origin(message.id)?.source === "external_cli") ? (
          <span>{nameNotice}</span>
        ) : null}
        {!history.error && turns.some(({ turn }) => turn.status === "conflict") ? (
          <button
            disabled={history.isFetching}
            type="button"
            onClick={() => {
              execute(() => history.refetch());
            }}
          >
            刷新对话记录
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
            正在加载对话记录…
          </p>
        ) : !history.error && messages.length === 0 && optimistic.length === 0 ? (
          <div className={styles["empty"]}>
            <span aria-hidden="true">✦</span>
            <strong>故事从这里开始</strong>
            <p>写下一个想法，无论它是一句话还是一个尚未成形的世界。</p>
          </div>
        ) : null}
        <ol className={styles["messages"]} aria-label="对话记录（按时间排序）">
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
                    : answerLabel(localCli ? projection?.origin(message.id) : undefined)}
                </strong>
                {message.role === "user" && !pairedUserIds.has(message.id) ? (
                  <span>已送达 · 回复尚未确认</span>
                ) : null}
                {message.role === "director" && projection?.replyTarget(message.id)?.kind === "unresolved" ? (
                  <span>正在等待原问题显示</span>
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
          Director 正在回复…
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
                <p>停止等待后，Director 仍可能回复。</p>
              ) : null}
              {canDetach && snapshot.activeRequest === "get" && turn.settlement !== null ? (
                <p>停止等待不会删除已保存的回复。</p>
              ) : null}
              {turn.view.kind === "absent" ? <p>原内容：{turn.intent.body.content}</p> : null}
              {error ? <ErrorDetails error={error} /> : null}
              <details className={styles["reference"]}>
                <summary>查看对话编号</summary>
                {shortenErrorReference(traceId)}
              </details>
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
                {turn.status === "retryable" ? "按原内容重试" : "查看处理结果"}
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
          {canUseCli ? "在大纲阶段，请选择已授权的外部助手继续提问。" : "这个阶段暂时不能向 Director 提问。"}
        </p>
      ) : null}
      {explicitChoice ? (
        <p className={styles["readOnly"]}>
          {unownedPending
            ? "上一条消息仍可能收到回复。另发一条不会取消上一条。"
            : "上一个问题可能还会收到回复。再问一次，两次的回复都会保留。"}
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
