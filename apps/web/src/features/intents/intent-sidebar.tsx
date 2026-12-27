/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：展示本章服务端规则与报告依据，只在当前编辑期内保留意图修改。
 */

"use client";

import * as React from "react";
import type { ChapterResource, RuleResource } from "@narrative-maestro/shared";
import { presentApiError } from "../../api/errors.ts";
import { deriveReviewSubmissionPolicy } from "../chapters/review-submission-policy.ts";
import type { EditorSidebarProps } from "../editor/editor-sidebar.ts";
import type { RuleSelectionSession } from "../rules/selection-session.ts";
import { intentFields } from "./intent-fields.ts";
import { IntentForm } from "./intent-form.tsx";
import { useIntentRule } from "./use-intent-rule.ts";
import styles from "./intent-sidebar.module.css";

interface PanelProps {
  readonly session: RuleSelectionSession;
  readonly access: EditorSidebarProps;
  readonly current: Readonly<RuleResource> | null;
  readonly openedAt: number | null;
  readonly expanded: boolean;
  readonly visited: boolean;
  readonly contentId: string;
  readonly refresh: () => void;
  readonly reading: boolean;
}

function Basis({
  chapter,
  rule
}: Readonly<{ chapter: Readonly<ChapterResource>; rule: Readonly<RuleResource> }>): React.ReactElement {
  const report = chapter.latest_review;
  const policy = deriveReviewSubmissionPolicy({
    operation: "publish",
    currentRule: rule,
    latestReport: report
  });
  const intents = intentFields(rule);
  return (
    <div className={styles["basis"]}>
      <p>
        当前安排第 {rule.revision} 版 · {intents.length} 条意图
      </p>
      <p>
        {!report
          ? "暂无审核报告。"
          : report.reviewed_rule_revision === undefined
            ? "旧报告没有记录当时的本章安排。"
            : `上次审核用的是第 ${report.reviewed_rule_revision} 版安排。`}
      </p>
      <strong>
        {policy.forced
          ? "保存正式版或恢复旧版时，必须重新审核。"
          : "保存正式版或恢复旧版时，可选择是否重审。"}
      </strong>
      <details>
        <summary>查看安排和意图编号</summary>
        <p>当前安排编号 {rule.id}</p>
        <p>当前意图编号 {intents.map((v) => v.id).join("、") || "无"}</p>
        {report?.reviewed_rule_id ? (
          <>
            <p>报告所用安排编号 {report.reviewed_rule_id}</p>
            <p>
              报告中的意图编号{" "}
              {report.reviewed_author_intent_ids?.length
                ? report.reviewed_author_intent_ids.join("、")
                : "无"}
            </p>
          </>
        ) : null}
      </details>
    </div>
  );
}

function IntentPanel({
  session,
  access,
  current,
  expanded,
  visited,
  contentId,
  refresh,
  reading,
  openedAt
}: PanelProps): React.ReactElement {
  const state = React.useSyncExternalStore(session.subscribe, session.getSnapshot, session.getSnapshot);
  const { patch } = state;
  const [dirty, setDirty] = React.useState(false);
  const [saved, confirm] = React.useState<Readonly<{ revision: number; unchanged: boolean }> | null>(null);
  const confirmation = React.useRef<HTMLParagraphElement>(null);
  React.useLayoutEffect(() => {
    // 成功替换表单后原按钮已卸载。若作者已转回正文或主动收起，不能抢走焦点。
    if (saved && document.activeElement === document.body) confirmation.current?.focus();
  }, [saved]);
  const { onPendingChange } = access;
  const pending = React.useCallback(
    (next: boolean) => {
      setDirty(next);
      onPendingChange(next);
    },
    [onPendingChange]
  );
  const base = patch.kind === "editing" ? patch.base : patch.attempt.base;
  const authorised = current?.id === session.ruleId && state.error === null;
  // 409 手工加载的 current 可以比当前筛选缓存新，不能让旧列表回写该基线。
  const server = state.conflict.kind === "conflict" ? state.conflict.evidence.current : base;
  // 写入在途或结果未明时，先前的规则不能证明现在是否可以关闭重审。
  const rule =
    authorised && (patch.kind === "editing" || patch.kind === "conflict")
      ? current.revision > server.revision
        ? current
        : server
      : null;
  const status =
    patch.kind === "submitting"
      ? "正在保存意图…"
      : patch.kind === "reconciling"
        ? "正在核对意图…"
        : patch.kind === "conflict"
          ? "本章安排已被修改"
          : dirty
            ? "有待处理的意图修改"
            : saved && rule?.revision === saved.revision
              ? saved.unchanged
                ? "意图未变化"
                : "意图已更新"
              : null;
  return (
    <>
      <p ref={confirmation} tabIndex={-1} className={styles["muted"]} role="status">
        {rule ? `本章安排第 ${rule.revision} 版` : "本章安排的版本待确认"}
        {status ? " · " + status : null}
      </p>
      {visited ? (
        <div id={contentId} hidden={!expanded}>
          <div className={styles["stack"]}>
            <p className={styles["muted"]}>
              打开时为第 {openedAt} 版。创作意图需要单独保存，审核时会参考你写下的用意。
            </p>
            {rule ? <Basis rule={rule} chapter={access.chapter} /> : null}
            {state.error ? (
              <p role="alert">暂时读不到本章安排，你填写的内容还在。请重新加载。</p>
            ) : !reading && current && current.id !== session.ruleId ? (
              <p role="alert">
                本章已关联另一份安排。
                {dirty ? "请先复制要保留的内容，再重新进入编辑。" : "请刷新本章安排。"}
              </p>
            ) : null}
            {!access.writable && access.inputAllowed ? (
              <p role="status">正文正在同步。你可以继续填写，同步后再保存意图。</p>
            ) : !access.writable ? (
              <p role="status">创作意图暂时只读。可以编辑正文后，就能修改意图。</p>
            ) : null}
            {dirty ? (
              <p className={styles["pending"]}>
                创作意图还有改动。请先保存或撤销这些改动，再保存版本、丢弃草稿或恢复旧版。收起侧栏会保留输入。
              </p>
            ) : null}
            <button
              type="button"
              disabled={reading || patch.kind === "submitting" || patch.kind === "reconciling"}
              onClick={refresh}
            >
              刷新本章安排
            </button>
            <IntentForm
              key={state.ownerVersion}
              access={access}
              base={base}
              state={state}
              session={session}
              enabled={authorised}
              visible={expanded}
              pending={pending}
              saved={confirm}
            />
          </div>
        </div>
      ) : null}
    </>
  );
}

export function IntentSidebar(access: EditorSidebarProps): React.ReactElement {
  const read = useIntentRule(access);
  const { binding, current } = read;
  const id = React.useId();
  const toggle = React.useRef<HTMLButtonElement>(null);
  const [display, setDisplay] = React.useState<"new" | "open" | "closed">("new");
  const expanded = display === "open";
  const close = (): void => {
    setDisplay("closed");
    toggle.current?.focus();
  };
  const open = (): void => {
    if (!access.signal.aborted) setDisplay("open");
  };
  return (
    <aside
      aria-label="创作意图侧栏"
      className={styles["panel"]}
      onKeyDown={(event) => {
        if (
          expanded &&
          event.key === "Escape" &&
          !event.nativeEvent.isComposing &&
          event.target instanceof Element &&
          !event.target.closest("dialog")
        ) {
          event.preventDefault();
          close();
        }
      }}
    >
      <button
        type="button"
        className={styles["toggle"]}
        ref={toggle}
        aria-expanded={expanded}
        aria-controls={binding?.session && display !== "new" ? id : undefined}
        onClick={expanded ? close : open}
      >
        本章创作意图 <span aria-hidden="true">{expanded ? "−" : "＋"}</span>
      </button>
      <div className={styles["stack"]}>
        {read.paused ? (
          <p role="status">等待联网核对本章安排…</p>
        ) : read.reading ? (
          <p role="status">正在核对本章安排…</p>
        ) : !current && !read.error && binding && !binding.failed && !binding.session ? (
          <p className={styles["muted"]}>
            {access.inputAllowed ? "可以直接写正文。" : "这章还没有安排。"}
            想记录伏笔或人物变化时，可以到“章节安排”添加本章安排。
          </p>
        ) : !current ? (
          <p role="alert">
            {read.error ? presentApiError(read.error).message : "无法核实本章安排，请刷新。"}
          </p>
        ) : null}
        {binding?.session ? (
          <IntentPanel
            key={binding.session.ruleId}
            session={binding.session}
            access={{ ...access, onPendingChange: binding.reportPending }}
            current={current}
            openedAt={binding.openedAt}
            visited={display !== "new"}
            contentId={id}
            expanded={expanded}
            refresh={binding.refresh}
            reading={read.reading}
          />
        ) : binding && expanded ? (
          <button type="button" disabled={read.reading} onClick={binding.refresh}>
            刷新本章安排
          </button>
        ) : null}
        {expanded ? (
          <button type="button" onClick={close}>
            收起创作意图
          </button>
        ) : null}
      </div>
    </aside>
  );
}
