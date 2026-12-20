/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在当前稿发起本章写作或讨论，跨页配对旧回复，只读轮询既有建议。
 */

"use client";
import * as React from "react";
import type { DirectorMessageResource } from "@narrative-maestro/shared";
import { ApiError } from "../../api/client.ts";
import { presentApiError } from "../../api/errors.ts";
import { askDirector, chapterTurns, readTurns, type RequestAction } from "./proposal-director.ts";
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

export function DirectorRequests({ state, enabled, owner, current, choose }: Props): React.ReactNode {
  const [content, write] = React.useState("");
  const [select, showSelect] = React.useState(false);
  const target = React.useRef<HTMLTextAreaElement>(null);
  const [rows, setRows] = React.useState<readonly DirectorMessageResource[]>([]);
  const [cursor, setCursor] = React.useState<string | null>(null);
  const { pending, notice, say, start } = useOperation(owner);
  const { snapshot } = state;
  const scope = snapshot.scope;
  const text = state.edit?.content ?? "";
  const turns = React.useMemo(() => chapterTurns(rows, scope.chapterId), [rows, scope.chapterId]);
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
      await new Promise<void>((resolve) => setTimeout(resolve, 700));
      signal.throwIfAborted();
    }
    return "还在写，你可以继续编辑，稍后从本章对话查看。";
  }
  function send(action: RequestAction) {
    if (!current() || pending) return;
    const selection = action === "rewrite" ? readRange(text, target.current) : null;
    if (action === "rewrite" && (!selection || selection.start === selection.end)) {
      say("请在原稿中选中想改写的文字。");
      return;
    }
    choose(null);
    start(
      "正在等 Director 回信，你可以继续写。",
      async (signal) => {
        const pair = await askDirector(snapshot, action, content, selection ?? undefined, signal, () => {
          if (!current()) throw new Error("原稿或编辑权限已变化");
        });
        signal.throwIfAborted();
        write("");
        showSelect(false);
        setRows((old) => [...pair, ...old]);
        const proposal = pair.find((row) => row.role === "director")?.proposal;
        if (!proposal) return "";
        say("正在另写一稿，你可以继续写。");
        return receive(proposal.writing_id, signal);
      },
      "暂未确认这次请求。先查看本章对话，避免重复委托。"
    );
  }
  function browse(older?: string) {
    start(
      "正在查看本章对话…",
      async (signal) => {
        const page = await readTurns(scope, signal, older);
        signal.throwIfAborted();
        const combined = older ? [...rows, ...page.items] : page.items;
        setRows(combined);
        setCursor(page.next_cursor);
        return chapterTurns(combined, scope.chapterId).length ? "" : "这页还没有本章的回信。";
      },
      "暂时无法查看本章对话。"
    );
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
          disabled={pending}
          onChange={(e) => {
            write(e.target.value);
          }}
        />
      </label>
      <div className={styles["actions"]}>
        <button
          type="button"
          disabled={!enabled || pending}
          onClick={() => {
            send("draft");
          }}
        >
          起草一版
        </button>
        <button
          type="button"
          disabled={!enabled || pending || !text}
          onClick={() => {
            send("continue");
          }}
        >
          接着写
        </button>
        <button
          type="button"
          disabled={!enabled || pending || !text}
          aria-expanded={select}
          onClick={() => {
            showSelect(!select);
          }}
        >
          改写选段
        </button>
        <button
          type="button"
          disabled={!enabled || pending}
          onClick={() => {
            send("discuss");
          }}
        >
          只讨论
        </button>
        <button
          type="button"
          disabled={pending}
          onClick={() => {
            browse();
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
              disabled={!enabled || pending}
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
      {turns.length ? (
        <div className={styles["turns"]} role="region" aria-label="本章对话">
          {turns.map(({ question, reply }) => {
            const id = reply.proposal?.writing_id;
            return (
              <article key={reply.id}>
                <p>
                  <strong>你</strong>　{question.content}
                </p>
                <p>
                  <strong>Director</strong>　{reply.content}
                </p>
                {id ? (
                  <div className={styles["actions"]}>
                    <button
                      type="button"
                      disabled={pending}
                      onClick={() => {
                        choose(null);
                        start("正在查看…", (signal) => receive(id, signal), "暂时无法打开这份建议。");
                      }}
                    >
                      查看建议稿
                    </button>
                  </div>
                ) : null}
              </article>
            );
          })}
        </div>
      ) : null}
      {cursor ? (
        <div className={styles["actions"]}>
          <button
            type="button"
            disabled={pending}
            onClick={() => {
              browse(cursor);
            }}
          >
            更早的对话
          </button>
        </div>
      ) : null}
    </>
  );
}
