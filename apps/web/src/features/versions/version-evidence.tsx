/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：只读显示所选历史正文和有向差异，让截断标记随查看、复制与导出保留。
 */

"use client";

import * as React from "react";
import type { ChapterDiffResource, ChapterVersionContentResource } from "@narrative-maestro/shared";
import { presentApiError } from "../../api/errors.ts";
import { AppState } from "../../ui/app-state.tsx";
import { CopyText } from "./copy-text.tsx";
import { useVersion, useVersionDiff } from "./use-versions.ts";
import { VersionIdentityError, type DiffRequest, type VersionRequest } from "./api.ts";
import styles from "./versions.module.css";

export function Waiting({ name }: { readonly name: string }): React.ReactElement {
  return (
    <AppState
      model={{
        kind: "loading",
        title: `正在读取${name}`,
        description: "正在核对版本信息。",
        skeletonRows: 2
      }}
    />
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
      label: "重新读取",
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
      <p className={styles["direction"]}>
        <code>{version.sha}</code>
      </p>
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

function ExportDiff({ diff }: Readonly<{ diff: ChapterDiffResource }>): React.ReactElement {
  const [failed, setFailed] = React.useState(false);
  const text = diffText(diff);
  function save(): void {
    setFailed(false);
    try {
      const url = URL.createObjectURL(new Blob([text], { type: "text/plain;charset=utf-8" }));
      try {
        const link = document.createElement("a");
        link.href = url;
        link.download = `版本对比-${diff.base_sha}-至-${diff.head_sha}${diff.diff_truncated ? "-不完整" : ""}.txt`;
        link.click();
      } finally {
        URL.revokeObjectURL(url);
      }
    } catch {
      setFailed(true);
    }
  }
  return (
    <div className={styles["actions"]}>
      <CopyText
        text={text}
        success={diff.diff_truncated ? "已复制不完整差异" : "已复制"}
        label={diff.diff_truncated ? "复制不完整差异" : "复制差异"}
      />
      <button type="button" onClick={save}>
        {diff.diff_truncated ? "导出不完整差异" : "导出差异"}
      </button>
      {failed ? <span role="alert">未能导出，请复制差异。</span> : null}
    </div>
  );
}

export function VersionDiff({ input }: Readonly<{ input: DiffRequest }>): React.ReactElement {
  const query = useVersionDiff(input);
  if (query.isPending) return <Waiting name="版本差异" />;
  if (query.isError) return <ReadFailure name="版本差异" error={query.error} retry={query.refetch} />;
  const diff = query.data;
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
      <p className={styles["direction"]}>
        <code>
          {diff.base_sha} → {diff.head_sha}
        </code>
      </p>
      {diff.diff_truncated ? (
        <p className={styles["warning"]} role="alert">
          对比不完整。差异已截断，统计为服务端返回的总行数。
        </p>
      ) : null}
      <pre tabIndex={0} onCopy={copySelection} className={styles["text"]}>
        {diff.diff_unified}
      </pre>
      <ExportDiff diff={diff} />
    </section>
  );
}
