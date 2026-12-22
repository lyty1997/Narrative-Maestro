/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在当前稿发起本章写作或讨论，跨页配对旧回复，只读轮询既有建议。
 */

"use client";
import * as React from "react";
import type { IdempotencyKey } from "../../api/idempotency.ts";
import { canContinueDirectorTurn } from "../director/chat-model.ts";
import { DirectorHistoryViewport } from "../director/history-viewport.tsx";
import type { RetainedDirectorTurn } from "../director/turn-controller.ts";
import { ApiError } from "../../api/client.ts";
import { presentApiError } from "../../api/errors.ts";
import { chapterWorkspace, requests, useChapterDirector, type RequestAction } from "./proposal-director.ts";
import { readCandidate } from "./proposal-api.ts";
import { moveInProposal, readRange, visibleText } from "./proposal-selection.ts";
import { asCandidate, type Candidate } from "./proposal-model.ts";
import type { ActiveDraftState } from "./sync-state.ts";
import styles from "./draft-proposals.module.css";

interface Props {
  readonly state: ActiveDraftState;
  readonly owner: AbortSignal;
  readonly enabled: boolean;
  readonly current: () => boolean;
  readonly choose: (candidate: Candidate | null) => void;
}

function useOperation(owner: AbortSignal) {
  const busy = React.useRef<AbortController | null>(null);
  const [notice, say] = React.useState("");
  const [pending, setPending] = React.useState(false);
  React.useEffect(
    () => () => {
      busy.current?.abort();
      busy.current = null;
    },
    []
  );
  function start(label: string, task: (signal: AbortSignal) => Promise<string>, failure: string) {
    if (busy.current || owner.aborted) return;
    const controller = new AbortController();
    busy.current = controller;
    const signal = AbortSignal.any([owner, controller.signal]);
    say(label);
    setPending(true);
    void task(signal)
      .then(
        (result) => {
          if (!signal.aborted) say(result);
        },
        (e: unknown) => {
          if (!signal.aborted) say(e instanceof ApiError ? presentApiError(e).message : failure);
        }
      )
      .finally(() => {
        if (busy.current === controller) {
          busy.current = null;
          if (!signal.aborted) setPending(false);
        }
      });
  }
  return { pending, notice, say, start };
}

function turnNotice({ turn, error }: RetainedDirectorTurn, waiting: boolean, reconciling: boolean) {
  if (turn.status === "conflict") return "暂时找不到对应的回信，请重新打开本章对话。";
  if (turn.status === "failed_final")
    return error instanceof ApiError
      ? presentApiError(error).message
      : "这次委托没有完成，请先查看当前稿件。";
  if (!waiting)
    return turn.view.kind === "paired"
      ? "已找到回信，查看这次委托即可继续。"
      : "还没确认这次委托的结果，可能仍在处理。";
  if (turn.settlement) return "已收到回信，正在更新对话。";
  return reconciling ? "正在查看上一次委托的结果…" : "正在等 Director 回信，你可以继续写。";
}

export function DirectorRequests({ state, enabled, owner, current, choose }: Props): React.ReactNode {
  const {
    controller,
    snapshot: session,
    history,
    turns,
    local,
    ordinary,
    explicitId,
    content,
    write,
    submitted
  } = useChapterDirector(state.snapshot.scope);
  const [confirmed, setConfirmed] = React.useState<string>();
  const awaitingCandidate = React.useRef<IdempotencyKey | null>(null);
  const [select, showSelect] = React.useState(false);
  const target = React.useRef<HTMLTextAreaElement>(null);
  const { pending, notice, say, start } = useOperation(owner);
  const { snapshot } = state;
  const scope = snapshot.scope;
  const text = state.edit?.content ?? "";
  const explicit = explicitId !== undefined && confirmed === explicitId;
  const canSend =
    controller && enabled && !pending && !history.error && history.history && (ordinary || explicit);
  const blocked = session.busy || session.reconciling || session.turn?.status === "conflict";
  const active = session.turn?.intent.body.workspace?.chapter_id === scope.chapterId;
  const latest = turns.at(-1);
  async function receive(id: string, signal: AbortSignal) {
    for (let i = 0; i < 12; i++) {
      const writing = await readCandidate(scope, id, signal);
      signal.throwIfAborted();
      const candidate = asCandidate(writing);
      if (candidate) {
        choose(candidate);
        return "";
      }
      if (writing.status === "failed") return "这次没有写成。你的原稿已保留。";
      if (writing.status === "outcome_unknown") return "还不能确定有没有写完。稍后请从本章对话查看。";
      if (writing.status === "superseded") return "这份建议已经失效。";
      if (i < 11)
        await new Promise<void>((resolve) => {
          const done = () => {
            clearTimeout(timer);
            signal.removeEventListener("abort", done);
            resolve();
          };
          const timer = setTimeout(done, 700);
          signal.addEventListener("abort", done, { once: true });
        });
      signal.throwIfAborted();
    }
    return "还在写，你可以继续编辑，稍后从本章对话查看。";
  }
  function openCandidate(id: string) {
    awaitingCandidate.current = null;
    choose(null);
    start("正在查看建议稿，你可以继续写。", (signal) => receive(id, signal), "暂时无法打开这份建议。");
  }
  // 只为本视图刚发起的委托自动打开建议。回看、切章和回读不重新派发任务。
  React.useEffect(() => {
    const turn = session.turn;
    if (!active || turn?.intent.key !== awaitingCandidate.current || pending) return;
    if (turn.status === "failed_final" || turn.status === "conflict") {
      awaitingCandidate.current = null;
      return;
    }
    if (turn.view.kind !== "paired") return;
    awaitingCandidate.current = null;
    const proposal = turn.view.reply.proposal;
    if (proposal) openCandidate(proposal.writing_id);
  });
  function run(action: () => Promise<void>) {
    const fail = () => {
      if (!owner.aborted) say("这次未能发送，请核对当前稿和本章对话。");
    };
    try {
      void action().catch(fail);
    } catch {
      fail();
    }
  }
  function send(action: RequestAction) {
    if (!controller || !canSend || !current() || owner.aborted || controller.getSnapshot() !== session)
      return;
    const selection = action === "rewrite" ? readRange(text, target.current) : null;
    if (action === "rewrite" && (!selection || selection.start === selection.end)) {
      say("请在原稿中选中想改写的文字。");
      return;
    }
    choose(null);
    say("");
    run(() => {
      const chapter = {
        workspace: chapterWorkspace(snapshot, action, selection),
        current: () => !owner.aborted && current()
      };
      const question = content.trim() || requests[action];
      const done = explicit ? controller.startNewTurn(question, chapter) : controller.send(question, chapter);
      const turn = controller.getSnapshot().turn;
      if (turn && turn !== session.turn) {
        submitted(turn.intent.key);
        awaitingCandidate.current = turn.intent.key;
        showSelect(false);
        setConfirmed(undefined);
      }
      return done;
    });
  }
  return (
    <>
      <label>
        想和 Director 商量什么？
        <textarea
          rows={2}
          placeholder="可以留空，直接选起草或接写"
          value={content}
          maxLength={4000}
          onChange={(e) => {
            write(e.target.value);
          }}
        />
      </label>
      {explicitId ? (
        <label className={styles["option"]}>
          <input
            type="checkbox"
            checked={explicit}
            onChange={(e) => {
              setConfirmed(e.target.checked ? explicitId : undefined);
            }}
          />
          上次提问可能还在处理。我想再问一次，可能会收到两份稿子。
        </label>
      ) : null}
      <div className={styles["actions"]}>
        <button
          type="button"
          disabled={!canSend}
          onClick={() => {
            send("draft");
          }}
        >
          起草一版
        </button>
        <button
          type="button"
          disabled={!canSend || !text}
          onClick={() => {
            send("continue");
          }}
        >
          接着写
        </button>
        <button
          type="button"
          disabled={!canSend || !text}
          aria-expanded={select}
          onClick={() => {
            showSelect(!select);
          }}
        >
          改写选段
        </button>
        <button
          type="button"
          disabled={!canSend}
          onClick={() => {
            send("discuss");
          }}
        >
          只讨论
        </button>
        <button
          type="button"
          disabled={history.isFetching}
          onClick={() => {
            run(history.refetch);
          }}
        >
          查看本章对话
        </button>
      </div>
      {select ? (
        <div className={styles["draft"]}>
          <label>
            选中要改写的原文。只会把这一段和你的要求交给 Director。
            <textarea
              key={state.edit?.generation}
              aria-label="选择改写范围"
              readOnly
              rows={5}
              ref={target}
              onKeyDown={moveInProposal}
              value={visibleText(text)}
            />
          </label>
          <div className={styles["actions"]}>
            <button
              type="button"
              disabled={!canSend}
              onClick={() => {
                send("rewrite");
              }}
            >
              请改写选中的文字
            </button>
          </div>
        </div>
      ) : null}
      {notice ? <p role="status">{notice}</p> : null}
      {history.error ? <p role="alert">暂时无法显示本章对话，请刷新。</p> : null}
      {session.busy && !active ? <p role="status">本书另有提问正在处理中。</p> : null}
      {session.turn?.status === "conflict" && !active ? (
        <p role="alert">这本书的对话有更新，请先打开 Director 查看。</p>
      ) : null}
      {local.map((entry) => {
        const { turn } = entry;
        const isCurrent = turn === session.turn;
        const key = turn.intent.key;
        const waiting = isCurrent && session.busy;
        const canStop =
          waiting && session.activeRequest && (!session.reconciling || turn.settlement !== null);
        if (turn.status === "succeeded" && turn.settlement !== null && !canStop) return null;
        return (
          <div key={key} className={styles["draft"]}>
            {!turns.some(({ question }) => question.id === turn.intent.body.client_message_id) ? (
              <p>
                <strong>你</strong>　{turn.intent.body.content}
              </p>
            ) : null}
            <p role={turn.status === "conflict" || turn.status === "failed_final" ? "alert" : "status"}>
              {turnNotice(entry, waiting, session.reconciling)}
            </p>
            <div className={styles["actions"]}>
              {canStop ? (
                <button type="button" onClick={() => controller?.detach()}>
                  稍后再看
                </button>
              ) : null}
              {controller && canContinueDirectorTurn(turn) ? (
                <button
                  type="button"
                  disabled={blocked || pending}
                  onClick={() => {
                    say("");
                    run(() => controller.continueReconciliation(key));
                  }}
                >
                  继续核对这次委托
                </button>
              ) : null}
            </div>
          </div>
        );
      })}
      {latest ? (
        <DirectorHistoryViewport
          key={scope.chapterId}
          projectId={scope.projectId}
          firstMessageId={turns[0]?.question.id}
          lastMessageId={latest.reply?.id ?? latest.question.id}
          className={styles["turns"] ?? ""}
          label="本章对话"
        >
          {turns.map(({ question, reply }) => {
            const id = reply?.proposal?.writing_id;
            return (
              <article key={question.id} data-message-id={question.id}>
                <p>
                  <strong>你</strong>　{question.content}
                </p>
                {reply ? (
                  <p>
                    <strong>Director</strong>　{reply.content}
                  </p>
                ) : (
                  <p>尚未收到回复。</p>
                )}
                {id ? (
                  <div className={styles["actions"]}>
                    <button
                      type="button"
                      disabled={pending}
                      onClick={() => {
                        openCandidate(id);
                      }}
                    >
                      查看建议稿
                    </button>
                  </div>
                ) : null}
              </article>
            );
          })}
        </DirectorHistoryViewport>
      ) : null}
      {history.hasNextPage ? (
        <div className={styles["actions"]}>
          <button
            type="button"
            disabled={history.isFetching}
            onClick={() => {
              run(history.loadOlder);
            }}
          >
            更早的对话
          </button>
        </div>
      ) : null}
    </>
  );
}
