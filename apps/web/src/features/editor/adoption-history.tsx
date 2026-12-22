/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：按采纳记录分别找回建议和原件，只对未再更改的本次工作稿提供撤销。
 */

"use client";
import * as React from "react";
import { LocalCliContext } from "../cli/local-context.ts";
import { adoptedDraft } from "../cli/history-api.ts";
import { Byline } from "../cli/byline.tsx";
import { withQueryReadTimeout } from "../../api/query-cache.ts";
import { createUuidV7 } from "@narrative-maestro/shared";
import { LocalComparison } from "../versions/local-comparison.tsx";
import { readCandidate, readLatest } from "./proposal-api.ts";
import { canUndo, type Original } from "./proposal-model.ts";
import type { ActiveDraftState } from "./sync-state.ts";
import styles from "./draft-proposals.module.css";

interface Props {
  readonly state: ActiveDraftState;
  readonly owner: AbortSignal;
  readonly enabled: boolean;
  readonly undo: (original: Original) => void;
}

export function AdoptionHistory({ state, owner, enabled, undo }: Props): React.ReactNode {
  const localCli = React.useContext(LocalCliContext);
  const [entry, show] = React.useState<Original | null>(null);
  const [suggestion, setSuggestion] = React.useState<Awaited<ReturnType<typeof adoptedDraft>> | null>(null);
  const [notice, say] = React.useState("正在查找原稿…");
  const { projectId, chapterId } = state.snapshot.scope;
  React.useEffect(() => {
    const scope = { projectId, chapterId };
    const controller = new AbortController();
    const signal = AbortSignal.any([owner, controller.signal]);
    async function load() {
      const original = await readLatest(scope, signal);
      signal.throwIfAborted();
      if (!original) {
        say("本章还没有采纳过建议。");
        return;
      }
      show(original);
      say("");
      const { last } = original;
      if ("cli_contribution_id" in last) {
        if (!localCli) {
          say("原稿已保留。重新开启外部助手后，可以查看当时采纳的建议。");
          return;
        }
        const draft = await withQueryReadTimeout(signal, (active) =>
          adoptedDraft(projectId, chapterId, last.cli_contribution_id, {
            signal: active,
            traceId: createUuidV7()
          })
        );
        signal.throwIfAborted();
        setSuggestion(draft);
        return;
      }
      const writing = await readCandidate(scope, last.writing_id, signal);
      signal.throwIfAborted();
      if (writing.usage_mode === "none") say("暂时无法查看那份建议。");
      else setSuggestion({ text: writing.text });
    }
    void load().catch(() => {
      if (!signal.aborted) say("暂时无法核对全部内容，请稍后重新打开。");
    });
    return () => {
      controller.abort();
    };
  }, [owner, projectId, chapterId, localCli]);
  const safe = entry && canUndo(state, entry);
  return (
    <section className={styles["draft"]} aria-label="上次采纳">
      <h4>上次采纳</h4>
      {notice ? <p role="status">{notice}</p> : null}
      {entry ? (
        <>
          {suggestion !== null ? (
            <details>
              <summary>当时选用的建议</summary>
              {"cli_contribution_id" in entry.last ? <Byline executor={suggestion.executor} /> : null}
              <pre>{suggestion.text}</pre>
            </details>
          ) : null}
          {entry.origin !== "draft" ? (
            <p>{entry.origin === "blank" ? "当时还没有工作稿。" : "当时从正式版开始，没有另存工作稿。"}</p>
          ) : null}
          <LocalComparison
            plain
            base={{ label: "采纳前", markdown: entry.content }}
            head={{ label: "当前稿", markdown: state.edit?.content ?? "" }}
          />
          {safe ? (
            <div className={styles["actions"]}>
              <button
                type="button"
                disabled={!enabled}
                onClick={() => {
                  undo(entry);
                }}
              >
                撤销这次采纳
              </button>
            </div>
          ) : (
            <p role="status">稿件已有更新。这里可以对照原稿，后来的修改会保留。</p>
          )}
        </>
      ) : null}
    </section>
  );
}
