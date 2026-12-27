"use client";

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：展示章节生成入口、临时预览、进度、用量与经核对的当前正文。
 */

import { WorkspaceLink as Link } from "../../ui/workspace-link.tsx";
import * as React from "react";
import { presentApiError } from "../../api/errors.ts";
import type { ChapterDetailSlotProps } from "../chapters/chapter-detail.tsx";
import { workspaceModulePath } from "../workspace/routes.ts";
import { useWriter, useWriterBody, useWriterEntry } from "./use-writer.ts";
import styles from "./writer-panel.module.css";

function Entry({
  slot,
  generate
}: Readonly<{
  slot: ChapterDetailSlotProps;
  generate: ReturnType<typeof useWriter>["generate"];
}>): React.ReactElement {
  const entry = useWriterEntry(slot, generate);
  const disabled = !slot.interactive;
  switch (entry.kind) {
    case "pending":
      return <p role="status">正在加载本章安排…</p>;
    case "error":
      return (
        <div className={styles["row"]}>
          <p role="alert">{entry.message}</p>
          <button type="button" disabled={disabled} onClick={entry.refresh}>
            重新加载本章安排
          </button>
        </div>
      );
    case "missing":
      return (
        <div className={styles["row"]}>
          <p>{entry.message}</p>
          <Link href={workspaceModulePath(slot.projectId, "rules")}>前往章节安排</Link>
        </div>
      );
    case "action":
      return (
        <>
          <div className={styles["row"]}>
            <p>使用本章安排第 {entry.revision} 版起草示例。</p>
            <button type="button" className={styles["primary"]} disabled={disabled} onClick={entry.start}>
              {entry.label}
            </button>
          </div>
          {entry.changed ? <p role="alert">正文或本章安排已有变化，请先查看最新版本。</p> : null}
        </>
      );
  }
}

function WriterWithBody({
  slot,
  entry
}: Readonly<{ slot: ChapterDetailSlotProps; entry: React.ReactNode }>): React.ReactElement {
  const { chapter, interactive } = slot;
  const current = useWriterBody(slot);
  const version = current.publishedVersion;
  // 新任务只依赖当前章节与规则。旧正文加载慢或暂时不可用时仍可生成，已知版本矛盾则先重读。
  let body: React.ReactNode;
  if (current.isPending) body = <p role="status">正在加载已保存正文…</p>;
  else if (current.conflict || version?.gitRef !== chapter.git_ref) {
    body = (
      <div className={styles["row"]}>
        <p role="alert">
          {version === null && current.error
            ? presentApiError(current.error).message
            : "章节版本已变化，请刷新正文。"}
        </p>
        <button type="button" disabled={!interactive} onClick={current.retry}>
          刷新正文
        </button>
      </div>
    );
  } else {
    body = (
      <div className={styles["manuscript"]}>
        <h3>当前已保存正文</h3>
        <div className={styles["body"]} role="region" aria-label="当前已保存正文" tabIndex={0}>
          {version.markdown === "" ? <i>正式正文为空。</i> : version.markdown}
        </div>
      </div>
    );
  }
  return (
    <>
      {current.conflict ? null : entry}
      {body}
    </>
  );
}

export function WriterPanel(slot: ChapterDetailSlotProps): React.ReactElement | null {
  const model = useWriter(slot);
  const { view, background, offerRule, canRecover } = model;
  if (!offerRule && !background && view.phase === "idle" && !model.showBody) return null;
  const alert = view.phase === "failed" || view.phase === "fault" || view.phase === "rejected";
  const entry = offerRule ? <Entry slot={slot} generate={model.generate} /> : null;
  return (
    <div className={styles["panel"]} inert={!slot.interactive && !canRecover && !view.receiving}>
      {(view.phase === "idle" || view.phase === "saved") && !offerRule && !background ? null : (
        <div className={styles["row"]}>
          <h2>章节生成</h2>
          {view.receiving ? (
            <button type="button" onClick={model.stop}>
              关闭预览
            </button>
          ) : null}
          {view.phase === "rejected" ? (
            <button type="button" onClick={model.refresh} disabled={!canRecover}>
              刷新章节
            </button>
          ) : null}
          {view.phase === "unknown" ? (
            <button
              type="button"
              className={styles["primary"]}
              onClick={model.resumeCheck}
              disabled={!canRecover}
            >
              查看处理结果
            </button>
          ) : null}
        </div>
      )}
      {view.message || view.usage.length > 0 ? (
        <div className={styles["row"]}>
          {view.message ? (
            <p role={alert ? "alert" : "status"} className={alert ? styles["warning"] : undefined}>
              {view.message}
            </p>
          ) : null}
          {view.usage.length > 0 ? (
            <details className={styles["cost"]}>
              <summary>查看生成用量</summary>
              <ul aria-label="生成用量" className={styles["usage"]}>
                {view.usage.map((line, index) => (
                  <li key={index}>{line}</li>
                ))}
              </ul>
            </details>
          ) : null}
        </div>
      ) : null}
      {background && !view.receiving && view.phase !== "fault" ? (
        <p className={styles["note"]}>正文正在生成，进度会自动更新。</p>
      ) : null}
      {view.receiving ? <p className={styles["note"]}>关闭预览后，正文仍会继续生成并保存。</p> : null}
      {view.desynced ? (
        <p role="alert" className={styles["warning"]}>
          预览漏掉了部分文字。生成结束后可查看已保存的正文。
        </p>
      ) : null}
      {view.preview ? (
        <div className={styles["manuscript"]}>
          <h3>生成预览 · 尚未保存</h3>
          <div className={styles["body"]} role="region" aria-label="生成预览" tabIndex={0}>
            {view.preview}
          </div>
        </div>
      ) : null}
      {model.showBody ? <WriterWithBody slot={slot} entry={entry} /> : entry}
    </div>
  );
}
