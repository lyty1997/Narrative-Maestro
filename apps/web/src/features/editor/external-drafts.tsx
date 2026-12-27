/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：按章列出外部候选，点选时固定比较稿，换选或离开即作废旧请求。
 */

"use client";

import * as React from "react";
import { cliExecutorLabel, type CliContributionReceipt } from "@narrative-maestro/shared";
import { nameNotice } from "../cli/byline.tsx";
import { contributionDetail } from "../cli/history-api.ts";
import { reading, useContributions } from "../cli/use-contributions.ts";
import { type Candidate } from "./proposal-model.ts";
import type { ActiveDraftState } from "./sync-state.ts";
import styles from "./draft-proposals.module.css";

interface Props {
  readonly state: ActiveDraftState;
  readonly owner: AbortSignal;
  readonly choose: (item: Candidate | null) => void;
  readonly candidate: Candidate | null;
}

function received(time: string) {
  return new Date(time).toLocaleString("zh-CN", { dateStyle: "short", timeStyle: "medium", hour12: false });
}

// 只给作者点开过的稿子显示开头。列表不会因展示摘要而批量读取正文。
function opening(text: string) {
  const line = text.trimStart().split(/[\r\n]/u, 1)[0] ?? "";
  if (!line || typeof Intl.Segmenter !== "function") return null;
  let count = 0;
  for (const part of new Intl.Segmenter("zh-CN").segment(line)) {
    if (count === 12) return line.slice(0, part.index) + "…";
    if (part.index + part.segment.length > 96) return null;
    count++;
  }
  return line;
}

function Candidates({ state, owner, choose, candidate }: Props) {
  const { projectId, chapterId } = state.snapshot.scope;
  const active = React.useMemo(
    () => ({
      signal: owner,
      check: () => {
        owner.throwIfAborted();
      }
    }),
    [owner]
  );
  const filter = React.useMemo(() => ({ chapterId, operationId: null }), [chapterId]);
  const { rows, next, busy, error, more } = useContributions(projectId, filter, active);
  const drafts = rows.filter((item) => item.kind === "draft");
  const pending = React.useRef<AbortController | null>(null);
  const [notice, show] = React.useState("");
  const [openings, remember] = React.useState<ReadonlyMap<string, string>>(() => new Map());
  const selected =
    candidate && "cli_contribution_id" in candidate.ref ? candidate.ref.cli_contribution_id : null;
  React.useLayoutEffect(
    () => () => {
      pending.current?.abort();
    },
    [owner, projectId, chapterId]
  );

  function preview(row: CliContributionReceipt) {
    if (owner.aborted || row.kind !== "draft" || row.chapter_id !== chapterId) return;
    pending.current?.abort();
    const controller = new AbortController();
    pending.current = controller;
    const { signal, context } = reading(active, controller);
    const basis = state.snapshot.baseline;
    choose(null);
    show("正在核对这份稿子…");
    void contributionDetail(projectId, row, context)
      .then((detail) => {
        if (signal.aborted) return;
        const hint = opening(detail.text);
        if (hint !== null) remember((prev) => new Map(prev).set(row.contribution_id, hint));
        choose({
          ref: { cli_contribution_id: row.contribution_id },
          ...(detail.executor && { executor: detail.executor }),
          chapterId,
          basis,
          text: detail.text,
          mode: "draft",
          applicable: !detail.stale
        });
        show("");
      })
      .catch(() => {
        if (!signal.aborted) show("暂时没能打开这份候选稿，请重新点选。");
      });
  }
  return (
    <>
      {busy ? <p role="status">正在查找本章的候选稿…</p> : null}
      {error ? <p role="alert">{error}</p> : null}
      {!error && !busy && !drafts.length ? (
        <p role="status">{next ? "最近的回复中没有候选稿，可以往前查找。" : "本章还没收到候选稿。"}</p>
      ) : null}
      {drafts.length ? (
        <p>
          选择一份稿子，对比确认后才会改动正文。
          {!candidate && drafts.some((item) => item.executor && item.executor !== "external_agent")
            ? nameNotice
            : null}
        </p>
      ) : null}
      <div className={styles["turns"]}>
        <div className={styles["actions"]}>
          {drafts.map((item, i) => (
            <button
              type="button"
              key={item.contribution_id}
              aria-pressed={selected === item.contribution_id}
              onClick={() => {
                preview(item);
              }}
            >
              候选 {i + 1} · {cliExecutorLabel(item.executor)}
              <br />
              <bdi>{openings.get(item.contribution_id) ?? received(item.created_at)}</bdi>
            </button>
          ))}
          {next ? (
            <button type="button" disabled={busy} onClick={more}>
              查找更早的候选稿
            </button>
          ) : null}
        </div>
      </div>
      {notice ? <p role="status">{notice}</p> : null}
    </>
  );
}

export function ExternalDrafts(props: Props) {
  const [revision, refresh] = React.useState(0);
  return (
    <>
      <div className={styles["actions"]}>
        <h4>本章收到的候选稿</h4>
        <button
          type="button"
          onClick={() => {
            props.choose(null);
            refresh((n) => n + 1);
          }}
        >
          刷新列表
        </button>
      </div>
      <Candidates key={props.state.snapshot.scope.chapterId + ":" + String(revision)} {...props} />
    </>
  );
}
