/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：只读显示所选历史正文和有向差异，让截断标记随查看、复制与导出保留。
 */

"use client";

import { downloadText } from "../../ui/download-text.ts";
import * as React from "react";
import type { ChapterDiffResource, ChapterVersionContentResource } from "@narrative-maestro/shared";
import { presentApiError } from "../../api/errors.ts";
import { AppState } from "../../ui/app-state.tsx";
import { SessionDate } from "../auth/session-date.tsx";
import { CopyText } from "./copy-text.tsx";
import { useVersion, useVersionDiff } from "./use-versions.ts";
import { VersionIdentityError, type DiffRequest, type HistoryItem, type VersionRequest } from "./api.ts";
import styles from "./versions.module.css";

export const sources = { author: "作者保存", writer: "AI 起草", revert: "恢复旧版" } satisfies Record<
  HistoryItem["source"],
  string
>;

// 摘要仅用于展示。完整备注和编号仍由服务端原值展示、复制和提交。
export function versionNote({ source, message }: HistoryItem): string {
  if (source === "writer" && /^\[writer\] draft: chapter \d+(?:\r?\n|$)/u.test(message))
    return "按本章安排生成的正文";
  const note = message.replace(/^\[author\] (?:edit|re-review|revert): /u, "");
  if (note === message) return message;
  if (/^Manual edit at \d\d:\d\d(?: \(re-review after approved\))?$/u.test(note))
    return message.startsWith("[author] re-review: ") ? "保存后重新提交审核" : "手动保存";
  return note;
}

export function Waiting({ name }: { readonly name: string }): React.ReactElement {
  return (
    <div className={styles["waiting"]}>
      <AppState
        model={{
          kind: "loading",
          title: `正在加载${name}`,
          description: "正在核对版本信息。",
          skeletonRows: 2
        }}
      />
    </div>
  );
}
export function ReadFailure({
  name,
  error,
  retry
}: Readonly<{ name: string; error: unknown; retry: () => Promise<unknown> }>): React.ReactElement {
  const state = presentApiError(error);
  const actions = [
    {
      kind: "action",
      id: "retry-versions",
      label: "刷新",
      intent: "primary",
      onSelect: () => {
        void retry().catch(() => undefined);
      }
    }
  ] as const;
  if (state.kind === "api_error" && state.httpStatus === 404)
    return (
      <AppState model={{ kind: "not_found", title: `找不到${name}`, description: state.message, actions }} />
    );
  if (state.kind === "api_error" && state.httpStatus === 401)
    return (
      <AppState
        model={{ kind: "unauthorized", title: "请重新登录", description: state.message, actions: [] }}
      />
    );
  return (
    <AppState
      model={{
        kind: "error",
        title: error instanceof VersionIdentityError ? "版本信息不一致" : `${name}读取失败`,
        error,
        actions
      }}
    />
  );
}

export type VersionAction = (version: Readonly<ChapterVersionContentResource>) => React.ReactNode;

export function VersionText({
  input,
  action
}: Readonly<{ input: VersionRequest; action: VersionAction | undefined }>): React.ReactElement {
  const query = useVersion(input);
  if (query.isPending) return <Waiting name="版本正文" />;
  if (query.isError) return <ReadFailure name="版本正文" error={query.error} retry={query.refetch} />;
  const version = query.data;
  return (
    <section aria-label="历史正文" className={styles["evidence"]}>
      <div className={styles["header"]}>
        <h3>历史正文</h3>
        <CopyText text={version.content_markdown} label="复制版本正文" />
      </div>
      <div className={styles["actions"]}>
        <span>{sources[version.source]}</span>
        <SessionDate instant={version.created_at} withTime />
        <details className={styles["direction"]}>
          <summary>查看版本编号</summary>
          <code>{version.sha}</code>
        </details>
      </div>
      {version.content_markdown === "" ? (
        <p>此版本正文为空。</p>
      ) : (
        <pre tabIndex={0} className={styles["text"]}>
          {version.content_markdown}
        </pre>
      )}
      {action?.(version)}
    </section>
  );
}

const partial = "【对比不完整，差异已截断】";
export function diffText(diff: Readonly<ChapterDiffResource>): string {
  return (
    (diff.diff_truncated ? partial + "\n" : "") + `${diff.base_sha} → ${diff.head_sha}\n${diff.diff_unified}`
  );
}

function ExportDiff({
  diff,
  reading
}: Readonly<{ diff: ChapterDiffResource; reading: string | null }>): React.ReactElement {
  const [failed, setFailed] = React.useState(false);
  const raw = reading === null;
  const text = raw ? diffText(diff) : (diff.diff_truncated ? partial + "\n" : "") + reading;
  const name = raw ? `版本对比-${diff.base_sha}-至-${diff.head_sha}` : "正文变化";
  const label = raw
    ? diff.diff_truncated
      ? "不完整的原始差异"
      : "原始差异"
    : diff.diff_truncated
      ? "不完整差异"
      : "差异";
  function save(): void {
    setFailed(false);
    try {
      downloadText(text, name + (diff.diff_truncated ? "-不完整" : "") + ".txt");
    } catch {
      setFailed(true);
    }
  }
  return (
    <div className={styles["actions"]}>
      <CopyText
        text={text}
        success={diff.diff_truncated ? "已复制不完整差异" : "已复制"}
        label={"复制" + label}
      />
      <button type="button" onClick={save}>
        导出{label}
      </button>
      {failed ? <span role="alert">未能导出，请复制差异。</span> : null}
    </div>
  );
}

// 只识别本服务生成且与本次方向严格一致的文件头。正文中的 ---、+++ 不是头。
function readingDiff(diff: Readonly<ChapterDiffResource>): string | null {
  const data = diff.diff_unified.replace(/^=+\n/u, "");
  const header = "--- " + diff.base_sha + "\n+++ " + diff.head_sha + "\n";
  if (!data.startsWith(header)) return null;
  const hunks = data.slice(header.length);
  if (!hunks && !diff.diff_truncated && !diff.stats.added_lines && !diff.stats.removed_lines)
    return "两版正文相同。";
  if (!hunks.startsWith("@@ ")) return null;
  return hunks
    .replace(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@$/gmu, "起点第 $1 行 → 终点第 $2 行")
    .replace(/^\\ No newline at end of file$/gmu, "（末尾没有换行）");
}

export function VersionDiff({ input }: Readonly<{ input: DiffRequest }>): React.ReactElement {
  const query = useVersionDiff(input);
  const [original, showOriginal] = React.useState(false);
  const reading = React.useMemo(() => (query.data ? readingDiff(query.data) : null), [query.data]);
  if (query.isPending) return <Waiting name="版本差异" />;
  if (query.isError) return <ReadFailure name="版本差异" error={query.error} retry={query.refetch} />;
  const diff = query.data;
  const content = original ? diff.diff_unified : reading;
  function copySelection(event: React.ClipboardEvent<HTMLPreElement>): void {
    if (!diff.diff_truncated) return;
    // 原生复制只能读取这份差异内的选区，避免把相邻工作稿带入剪贴板。
    event.preventDefault();
    const selection = window.getSelection();
    if (
      !selection ||
      !event.currentTarget.contains(selection.anchorNode) ||
      !event.currentTarget.contains(selection.focusNode)
    )
      return;
    event.clipboardData.setData("text/plain", partial + "\n" + selection.toString());
  }
  return (
    <section aria-label="历史版本差异" className={styles["evidence"]}>
      <div className={styles["header"]}>
        <h3>版本差异</h3>
        <span className={styles["meta"]}>
          新增 {diff.stats.added_lines} 行 · 删除 {diff.stats.removed_lines} 行
        </span>
      </div>
      <p>从起点到终点，带「+」的行是新增内容，带「-」的行是删去的内容。</p>
      <details className={styles["direction"]}>
        <summary>查看对比的版本编号</summary>
        <code>
          {diff.base_sha} → {diff.head_sha}
        </code>
      </details>
      {diff.diff_truncated ? (
        <p className={styles["warning"]} role="alert">
          只显示了部分改动，行数按全部改动统计。
        </p>
      ) : null}
      {content === null ? (
        <p role="status">暂时无法显示正文变化，请查看原始差异。</p>
      ) : (
        <pre tabIndex={0} onCopy={copySelection} className={styles["text"]}>
          {content}
        </pre>
      )}
      <button
        type="button"
        onClick={() => {
          showOriginal(!original);
        }}
      >
        {original ? (reading === null ? "收起原始差异" : "返回正文变化") : "查看原始差异"}
      </button>
      {content !== null ? (
        <ExportDiff key={original ? "original" : "reading"} diff={diff} reading={original ? null : reading} />
      ) : null}
    </section>
  );
}
