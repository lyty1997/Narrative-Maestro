"use client";

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：呈现当前项目的权威章节元数据，并向下游提供受控挂载槽。
 */

import type { ChapterResource } from "@narrative-maestro/shared";
import LinkModule from "next/link.js";
import * as React from "react";

import { presentApiError } from "../../api/errors.ts";
import { presentChapterStatus, presentDraftStatus } from "../../api/statuses.ts";
import { AppState } from "../../ui/app-state.tsx";
import { SessionDate } from "../auth/session-date.tsx";
import { useWorkspaceProject } from "../workspace/project-context.tsx";
import { workspaceModulePath } from "../workspace/routes.ts";
import { ChapterProjectMismatchError } from "./detail-api.ts";
import { useChapterDetail } from "./use-chapter-detail.ts";
import styles from "./chapter-detail.module.css";

const Link = LinkModule.default;

export interface ChapterDetailSlotProps {
  readonly projectId: string;
  // 槽位保留期间这是最近一次校验快照；feature 命令仍须以当前权威读取校验准入。
  readonly chapter: Readonly<ChapterResource>;
}

export type ChapterDetailSlots = Readonly<
  Partial<
    Record<
      "writer" | "autoReview" | "reviewer" | "versions" | "editor",
      React.ComponentType<ChapterDetailSlotProps>
    >
  >
>;

const SLOT_LABELS = [
  ["writer", "章节生成"],
  ["autoReview", "自动审核"],
  ["reviewer", "章节审核"],
  ["versions", "章节版本"],
  ["editor", "作者编辑"]
] as const satisfies readonly (readonly [keyof ChapterDetailSlots, string])[];

function ChapterReadFailure({
  error,
  retry
}: Readonly<{ error: unknown; retry: () => Promise<unknown> }>): React.ReactElement {
  return (
    <AppState
      model={{
        kind: "error",
        title: "章节读取失败",
        error,
        actions: [
          {
            kind: "action",
            id: "retry-chapter-detail",
            label: "重新读取",
            intent: "primary",
            onSelect: () => {
              void retry().catch(() => undefined);
            }
          }
        ]
      }}
    />
  );
}

function ProjectChapterDetail({
  projectId,
  chapterId,
  slots
}: Readonly<{ projectId: string; chapterId: string; slots?: ChapterDetailSlots }>): React.ReactElement {
  // 基座只读取元数据；下游正文消费者必须另行使用 includeContent=true。
  const query = useChapterDetail(projectId, chapterId, false);
  const chapter = query.chapter ?? query.retainedChapter;
  if (query.isPending && chapter === null)
    return (
      <AppState
        model={{
          kind: "loading",
          title: "正在读取章节",
          description: "正在核对当前项目的章节信息。",
          skeletonRows: 3
        }}
      />
    );
  if (query.isError && query.retainedChapter === null) {
    const presentation = presentApiError(query.error);
    if (
      query.error instanceof ChapterProjectMismatchError ||
      (presentation.kind === "api_error" &&
        presentation.httpStatus === 404 &&
        presentation.errorCode === "chapter.not_found")
    )
      return (
        <AppState
          model={{
            kind: "not_found",
            title: "找不到该章节",
            description: "章节可能已删除，或不属于当前项目。",
            actions: []
          }}
        />
      );
    if (presentation.kind === "api_error" && presentation.httpStatus === 401)
      return (
        <AppState
          model={{
            kind: "unauthorized",
            title: "登录状态已失效",
            description: "请重新登录后查看章节。",
            actions: []
          }}
        />
      );
    return <ChapterReadFailure error={query.error} retry={query.refetch} />;
  }
  if (chapter === null) {
    return (
      <AppState
        model={{ kind: "error", title: "章节暂时不可用", error: new Error("章节缺少权威数据"), actions: [] }}
      />
    );
  }
  const status = presentChapterStatus(chapter.status);
  const draft = presentDraftStatus(chapter.draft_substate);
  // portal 的 DOM 位于 inert 区域外，但 React 事件仍沿槽位组件树传播。
  const withholdRetainedAction = (event: React.SyntheticEvent): void => {
    if (query.retainedChapter === null) return;
    event.preventDefault();
    event.stopPropagation();
  };
  return (
    <article
      className={styles["detail"]}
      aria-labelledby="chapter-detail-title"
      aria-busy={query.isPending || (query.retainedChapter !== null && query.fetchStatus !== "idle")}
    >
      <Link className={styles["back"]} href={workspaceModulePath(projectId, "chapters")}>
        <span aria-hidden="true">← </span>返回章节列表
      </Link>
      <header className={styles["header"]}>
        <p className={styles["eyebrow"]}>第 {chapter.chapter_number} 章</p>
        <h1 id="chapter-detail-title">{chapter.title}</h1>
        <p className={styles["badges"]}>
          <span data-tone={status.tone}>{status.label}</span>
          <span>{draft.label}</span>
        </p>
      </header>
      <section className={styles["summary"]} aria-labelledby="chapter-summary-title">
        <h2 id="chapter-summary-title">章节概况</h2>
        <dl>
          <div>
            <dt>章节 ID</dt>
            <dd>{chapter.id}</dd>
          </div>
          <div>
            <dt>分卷 ID</dt>
            <dd>{chapter.volume_id}</dd>
          </div>
          <div>
            <dt>章节版本</dt>
            <dd>{chapter.revision}</dd>
          </div>
          <div>
            <dt>已发布版本</dt>
            <dd>{chapter.git_ref === null ? "暂无" : "已有"}</dd>
          </div>
          <div>
            <dt>未发布草稿</dt>
            <dd>{chapter.has_unpublished_draft ? "有" : "无"}</dd>
          </div>
          <div>
            <dt>草稿版本</dt>
            <dd>{chapter.draft_revision}</dd>
          </div>
          <div>
            <dt>草稿更新</dt>
            <dd>
              {chapter.draft_updated_at === null ? (
                "暂无"
              ) : (
                <SessionDate instant={chapter.draft_updated_at} />
              )}
            </dd>
          </div>
        </dl>
      </section>
      {query.retainedChapter === null ? null : query.fetchStatus !== "idle" ? (
        <p role="status">正在刷新章节信息，操作暂不可用。</p>
      ) : (
        <ChapterReadFailure error={query.error} retry={query.refetch} />
      )}
      {SLOT_LABELS.map(([name, label]) => {
        const Slot = slots?.[name];
        return Slot === undefined ? null : (
          <section
            className={styles["slot"]}
            aria-label={label}
            inert={query.retainedChapter !== null}
            onClickCapture={withholdRetainedAction}
            onSubmitCapture={withholdRetainedAction}
            onKeyDownCapture={withholdRetainedAction}
            onKeyUpCapture={withholdRetainedAction}
            onPointerDownCapture={withholdRetainedAction}
            onPointerUpCapture={withholdRetainedAction}
            onMouseDownCapture={withholdRetainedAction}
            onMouseUpCapture={withholdRetainedAction}
            onChangeCapture={withholdRetainedAction}
            key={name}
          >
            <Slot projectId={projectId} chapter={chapter} />
          </section>
        );
      })}
    </article>
  );
}

export function ChapterDetail({
  chapterId,
  slots
}: Readonly<{ chapterId: string; slots?: ChapterDetailSlots }>): React.ReactElement {
  const project = useWorkspaceProject();
  return (
    <ProjectChapterDetail
      key={`${project.id}:${chapterId}`}
      projectId={project.id}
      chapterId={chapterId}
      {...(slots === undefined ? {} : { slots })}
    />
  );
}
