"use client";

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：呈现当前项目的权威章节元数据，并向下游提供受控挂载槽。
 */

import type { ChapterResource } from "@narrative-maestro/shared";
import { WorkspaceLink as Link } from "../../ui/workspace-link.tsx";
import * as React from "react";

import { ApiClientContractError, isTemporaryApiReadFailure } from "../../api/client.ts";
import { presentApiError } from "../../api/errors.ts";
import { presentChapterStatus, presentDraftStatus } from "../../api/statuses.ts";
import { ApiResponseReadError } from "../../api/transport-errors.ts";
import { AppState } from "../../ui/app-state.tsx";
import { AppStateFrame } from "../../ui/app-state-frame.tsx";
import { SessionDate } from "../auth/session-date.tsx";
import { useWorkspaceActivityStatus } from "../workspace/activity-context.tsx";
import { useWorkspaceProject } from "../workspace/project-context.tsx";
import { workspaceModulePath } from "../workspace/routes.ts";
import { ChapterProjectMismatchError } from "./detail-api.ts";
import { useChapterDetail, type ChapterDetailQueryResult } from "./use-chapter-detail.ts";
import styles from "./chapter-detail.module.css";

export interface ChapterDetailSlotProps {
  readonly projectId: string;
  // 槽位保留期间这是最近一次校验快照；feature 命令仍须以当前权威读取校验准入。
  readonly chapter: Readonly<ChapterResource>;
  // Portal 的实际容器需同步 inert，编辑器和非 DOM 命令也依此暂停交互。
  readonly interactive: boolean;
  // 只允许原操作从新一轮读取恢复。保留的快照不能授权写入。
  readonly allowWriterRecovery?: boolean;
  readonly onWriterReceivingChange?: (receiving: boolean) => void;
  // 保留当前编辑期在自动保存回读及在审轮询期间的本地输入，仍由 interactive 约束全部写命令。
  readonly onEditorInputChange?: (saving: boolean) => void;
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
  ["editor", "作者编辑"],
  ["versions", "章节版本"]
] as const satisfies readonly (readonly [keyof ChapterDetailSlots, string])[];

/** Portal 在槽位 DOM 外，焦点事件仍沿 React 树抵达槽位。只冻结本视图拥有的焦点，不影响外部控件。 */
function useSlotInteractionGuard(retained: boolean): React.HTMLAttributes<HTMLElement> {
  const focused = React.useRef<HTMLElement | null>(null);
  const frozenInput = React.useRef<{ target: HTMLInputElement | HTMLTextAreaElement; value: string } | null>(
    null
  );
  React.useLayoutEffect(() => {
    const target = focused.current;
    if (!retained || !target) return;
    if (target.ownerDocument.activeElement !== target) return;
    // 输入法可能在失焦时提交最后一次编辑，input 到达时 DOM 的值已经改变。
    if (
      target instanceof HTMLTextAreaElement ||
      (target instanceof HTMLInputElement && target.type !== "file")
    )
      frozenInput.current = { target, value: target.value };
    const wasInert = target.hasAttribute("inert");
    if (!wasInert) target.setAttribute("inert", "");
    target.blur();
    focused.current = null;
    return () => {
      frozenInput.current = null;
      if (!wasInert) target.removeAttribute("inert");
    };
  }, [retained]);
  const block = (event: React.SyntheticEvent): void => {
    event.preventDefault();
    event.stopPropagation();
  };
  if (!retained)
    return {
      onFocusCapture: (event) => {
        focused.current =
          event.target instanceof HTMLElement && !event.currentTarget.contains(event.target)
            ? event.target
            : null;
      },
      onBlurCapture: () => {
        focused.current = null;
      }
    };
  const blockInput = (event: React.SyntheticEvent): void => {
    block(event);
    const input = frozenInput.current;
    if (input?.target === event.target && input.target.value !== input.value)
      input.target.value = input.value;
  };
  return {
    inert: true,
    // 暂停导致的失焦不能触发编辑器的自动保存。
    onBlurCapture: block,
    onFocusCapture: (event) => {
      block(event);
      if (event.target instanceof HTMLElement) event.target.blur();
    },
    onClickCapture: block,
    onDoubleClickCapture: block,
    onSubmitCapture: block,
    onKeyDownCapture: block,
    onKeyUpCapture: block,
    onPointerDownCapture: block,
    onPointerUpCapture: block,
    onMouseDownCapture: block,
    onMouseUpCapture: block,
    onBeforeInputCapture: block,
    onInputCapture: blockInput,
    onChangeCapture: blockInput,
    onCutCapture: block,
    onPasteCapture: block,
    onDragOverCapture: block,
    onDropCapture: block
  };
}

function ChapterReadFailure({
  error,
  refetch,
  refreshTimedOut
}: Pick<ChapterDetailQueryResult, "error" | "refetch" | "refreshTimedOut">): React.ReactElement {
  // 损坏的成功响应在数据进入各槽位之前已被拒绝。这里不能假装成可重试的网络错误。
  if (error instanceof ApiClientContractError && error.reason === "malformed_success_envelope")
    return (
      <AppStateFrame
        eyebrow="章节详情"
        title="章节读取失败"
        description="章节数据格式不符合要求，暂时无法显示。请联系维护者。"
        tone="danger"
        role="alert"
        actions={[]}
      />
    );
  const actions = [
    {
      kind: "action",
      id: "retry-chapter-detail",
      label: "重新读取",
      intent: "primary",
      onSelect: () => {
        void refetch().catch(() => undefined);
      }
    }
  ] as const;
  if (refreshTimedOut || (error instanceof ApiResponseReadError && isTemporaryApiReadFailure(error)))
    return (
      <AppStateFrame
        eyebrow="章节详情"
        title={refreshTimedOut ? "章节信息刷新超时" : "章节读取失败"}
        description={
          refreshTimedOut
            ? "当前显示的是上次读取的版本。请重新读取后继续操作。"
            : "章节信息接收中断，请重新读取。"
        }
        tone="warning"
        role="alert"
        actions={actions}
      />
    );
  return <AppState model={{ kind: "error", title: "章节读取失败", error, actions }} />;
}

export function MissingChapter(): React.ReactElement {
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
}

// 顶栏只描述服务端已确认的版本，不为编辑器里尚未同步的输入背书。
function chapterActivity(chapter: Readonly<ChapterResource> | null) {
  if (!chapter) return {};
  return {
    generationStatus:
      chapter.draft_substate !== null
        ? presentDraftStatus(chapter.draft_substate).label
        : chapter.status === "BACKLOG"
          ? "尚未开始"
          : "未在生成",
    recentSaveStatus: chapter.has_unpublished_draft
      ? "有云端草稿"
      : chapter.git_ref
        ? "已有正式版"
        : "尚无正文"
  };
}

function ProjectChapterDetail({
  projectId,
  chapterId,
  slots
}: Readonly<{ projectId: string; chapterId: string; slots?: ChapterDetailSlots }>): React.ReactElement {
  // 基座只读取元数据；下游正文消费者必须另行使用 includeContent=true。
  const query = useChapterDetail(projectId, chapterId, false);
  const chapter = query.chapter ?? query.retainedChapter;
  useWorkspaceActivityStatus(chapterActivity(query.chapter));
  const interaction = useSlotInteractionGuard(query.retainedChapter !== null);
  const [writerReceiving, setWriterReceiving] = React.useState(false);
  const [editorInput, setEditorInput] = React.useState(false);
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
      return <MissingChapter />;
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
    return <ChapterReadFailure {...query} />;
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
          {chapter.has_unpublished_draft ? <span data-tone="warning">有未发布草稿</span> : null}
        </p>
      </header>
      {query.retainedChapter !== null && query.fetchStatus !== "idle" ? (
        <p className={styles["refresh"]} role="status">
          {writerReceiving
            ? "正在刷新章节信息，仍可停止接收。"
            : editorInput && query.isFetching
              ? "正在核对草稿，仍可在本页输入。"
              : "正在刷新章节信息，操作暂不可用。"}
        </p>
      ) : null}
      <details className={styles["summary"]}>
        <summary>
          <h2>章节概况</h2>
        </summary>
        <dl>
          <div>
            <dt>生成状态</dt>
            <dd>{draft.label}</dd>
          </div>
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
      </details>
      {query.retainedChapter !== null && query.fetchStatus === "idle" ? (
        <ChapterReadFailure {...query} />
      ) : null}
      {chapter.status === "BLOCKED" && query.chapter ? (
        <aside className={styles["blocked"]} aria-label="本章已暂停">
          <p>
            本章已暂停自动生成。你可以继续写工作稿，也可以检查故事大纲和本章安排。保存修改不会自动恢复生成。
          </p>
          <Link href={workspaceModulePath(projectId, "outline")}>查看大纲</Link>
          <Link href={workspaceModulePath(projectId, "rules")}>查看本章安排</Link>
        </aside>
      ) : null}
      {SLOT_LABELS.map(([name, label]) => {
        const Slot = slots?.[name];
        // Writer 自行隔离命令。保留期间允许随时关闭本地接收，读取停止后才允许恢复对账。
        // 父容器的 inert 会让输入框直接失焦。只保留已持锁编辑器的在途输入，其它槽位仍整体冻结。
        const allowInput = name === "editor" && editorInput && query.isFetching;
        const allowWriterRecovery =
          name === "writer" && query.retainedChapter !== null && query.fetchStatus === "idle";
        return Slot === undefined ? null : (
          <section
            className={styles["slot"]}
            aria-label={label}
            {...(allowInput || allowWriterRecovery || (name === "writer" && writerReceiving)
              ? {}
              : interaction)}
            key={name}
          >
            <Slot
              projectId={projectId}
              chapter={chapter}
              interactive={query.chapter !== null}
              allowWriterRecovery={allowWriterRecovery}
              {...(name === "writer" ? { onWriterReceivingChange: setWriterReceiving } : {})}
              {...(name === "editor" ? { onEditorInputChange: setEditorInput } : {})}
            />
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
