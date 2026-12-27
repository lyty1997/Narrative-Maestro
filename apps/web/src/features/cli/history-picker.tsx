"use client";

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：只有作者主动展开才读取旧主会话，授权前逐对预览并保留完整的提问与回答。
 */

import * as React from "react";
import { createQueryOperationContextOwner } from "../../api/query-options.ts";
import { fetchSourcedDirectorPage } from "../director/api.ts";
import { answerLabel, nameNotice, type AnswerSource } from "./byline.tsx";
import type { CliLifetime } from "./lifetime.ts";
import styles from "./assistant.module.css";

export interface SharedPair extends Readonly<AnswerSource> {
  readonly questionId: string;
  readonly answerId: string;
  readonly question: string;
  readonly answer: string;
}

function PairText({ pair }: { pair: SharedPair }): React.ReactElement {
  return (
    <div className={styles["excerpt"]}>
      <strong>你</strong>
      <div>{pair.question}</div>
      <strong>{answerLabel(pair)}</strong>
      <div>{pair.answer}</div>
    </div>
  );
}
export function SharedHistory({ selected }: { selected: SharedPair[] }): React.ReactElement | null {
  if (!selected.length) return null;
  return (
    <>
      <h3>共享以下 {selected.length} 组完整问答</h3>
      {selected.some((pair) => pair.source === "external_cli") ? (
        <p className={styles["muted"]}>{nameNotice}</p>
      ) : null}
      {selected.map((pair) => (
        <PairText key={pair.questionId} pair={pair} />
      ))}
    </>
  );
}

interface PickerProps {
  projectId: string;
  owner: CliLifetime;
  selected: SharedPair[];
  change: (selection: SharedPair[]) => void;
}

export function HistoryPicker({ projectId, owner, selected, change }: PickerProps): React.ReactElement {
  const historyHint = React.useId();
  const [opened, open] = React.useState(false);
  const [pairs, setPairs] = React.useState<SharedPair[]>([]);
  const [next, setNext] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(false);
  const [failed, setFailed] = React.useState(false);
  const reading = React.useRef<AbortController | null>(null);
  React.useEffect(
    () => () => {
      reading.current?.abort();
    },
    []
  );
  async function load(): Promise<void> {
    reading.current?.abort();
    const controller = new AbortController();
    reading.current = controller;
    const signal = AbortSignal.any([owner.signal, controller.signal]);
    setBusy(true);
    setFailed(false);
    try {
      owner.check();
      const page = await fetchSourcedDirectorPage(
        { project_id: projectId, limit: 5, ...(next !== null && { cursor: next }) },
        createQueryOperationContextOwner()(AbortSignal.any([signal, AbortSignal.timeout(20000)])),
        owner.check
      );
      if (signal.aborted) return;
      const complete: SharedPair[] = [];
      const reviewed = [...pairs, ...selected];
      for (const [index, answer] of page.messages.entries()) {
        if (answer.role !== "director") continue;
        const question = page.messages[index + 1];
        if (question?.id !== answer.reply_to_message_id) throw new Error("对话不完整");
        const known = reviewed.find(
          (item) =>
            item.questionId === question.id ||
            item.answerId === answer.id ||
            item.questionId === answer.id ||
            item.answerId === question.id
        );
        if (
          known &&
          (known.questionId !== question.id ||
            known.answerId !== answer.id ||
            known.answer !== answer.content ||
            known.question !== question.content ||
            known.source !== answer.source ||
            known.executor !== answer.executor)
        )
          throw new Error("这组问答与已核对的记录不符");
        if (!known || !pairs.includes(known))
          complete.push({
            questionId: question.id,
            answerId: answer.id,
            question: question.content,
            answer: answer.content,
            source: answer.source,
            executor: answer.executor
          });
      }
      setPairs((previous) => [...previous, ...complete]);
      setNext(page.next_cursor);
    } catch {
      if (!signal.aborted) setFailed(true);
    } finally {
      if (!signal.aborted) setBusy(false);
    }
  }
  const visible = [
    ...selected.filter((p) => !pairs.some((item) => item.questionId === p.questionId)),
    ...pairs
  ];
  return (
    <fieldset aria-describedby={historyHint}>
      <legend>以前的 Director 对话 · 已选 {selected.length} 组</legend>
      <p id={historyHint}>勾选后，助手能看到这组完整问答，包括其中引用的原文。</p>
      <button
        type="button"
        className={styles["historyToggle"]}
        aria-expanded={opened}
        onClick={() => {
          if (!opened && !pairs.length && !next && !busy) void load();
          open(!opened);
        }}
      >
        {opened ? "收起旧对话" : "预览旧对话"}
      </button>
      {opened ? (
        <div className={styles["stack"]}>
          {visible.some((pair) => pair.source === "external_cli") ? (
            <p className={styles["muted"]}>{nameNotice}</p>
          ) : null}
          {visible.map((pair) => {
            const checked = selected.some((item) => item.questionId === pair.questionId);
            return (
              <div key={pair.questionId}>
                <label>
                  <input
                    type="checkbox"
                    checked={checked}
                    onChange={(e) => {
                      change(
                        e.target.checked
                          ? [...selected, pair]
                          : selected.filter((item) => item.questionId !== pair.questionId)
                      );
                    }}
                  />
                  共享这组问答
                </label>
                <PairText pair={pair} />
              </div>
            );
          })}
          {busy ? (
            <p role="status">正在加载对话…</p>
          ) : failed ? (
            <p role="alert">暂时无法加载以前的对话，请重试。</p>
          ) : !visible.length ? (
            <p>这里还没有可以分享的完整问答。</p>
          ) : null}
          {next || failed ? (
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                void load();
              }}
            >
              {failed ? "重新加载" : "更早的问答"}
            </button>
          ) : null}
        </div>
      ) : null}
    </fieldset>
  );
}
