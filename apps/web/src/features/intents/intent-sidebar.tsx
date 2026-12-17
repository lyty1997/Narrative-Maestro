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
        当前规则第 {rule.revision} 版 · {intents.length} 条意图
      </p>
      <p>
        {!report
          ? "暂无审核报告。"
          : report.reviewed_rule_revision === undefined
            ? "历史报告未记录审核依据。"
            : `最近报告使用规则第 ${report.reviewed_rule_revision} 版。`}
      </p>
      <strong>{policy.forced ? "保存版本和回退都必须重新审核。" : "保存版本和回退时可选择是否重审。"}</strong>
      <details>
        <summary>查看审核依据</summary>
        <p>当前规则 {rule.id}</p>
        <p>当前意图 {intents.map((v) => v.id).join("、") || "无"}</p>
        {report?.reviewed_rule_id ? (
          <>
            <p>报告规则 {report.reviewed_rule_id}</p>
            <p>
              报告意图{" "}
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
          ? "规则发生冲突"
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
        {rule ? `规则第 ${rule.revision} 版` : "规则待核实"}
        {status ? " · " + status : null}
      </p>
      {visited ? (
        <div id={contentId} hidden={!expanded}>
          <div className={styles["stack"]}>
            <p className={styles["muted"]}>
              打开时为第 {openedAt} 版。意图单独保存，审核仍会检查世界规则、人物动机、因果和执行质量。
            </p>
            {rule ? <Basis rule={rule} chapter={access.chapter} /> : null}
            {state.error || (!reading && current && current.id !== session.ruleId) ? (
              <p role="alert">无法核实规则身份或版本，请重新读取。原表单已保留。</p>
            ) : null}
            {!access.writable && access.inputAllowed ? (
              <p role="status">正文同步中，可继续填写。核实后可保存意图。</p>
            ) : !access.writable ? (
              <p role="status">意图当前只读，取得本章编辑权并核实草稿后才能修改。</p>
            ) : null}
            {dirty ? (
              <p className={styles["pending"]}>
                本地修改尚未核实。请先处理意图，再保存版本、丢弃或回退。收起后仍保留在本页。
              </p>
            ) : null}
            <button
              type="button"
              disabled={reading || patch.kind === "submitting" || patch.kind === "reconciling"}
              onClick={refresh}
            >
              重新读取规则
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
          <p role="status">等待联网核对本章规则…</p>
        ) : read.reading ? (
          <p role="status">正在核对本章规则…</p>
        ) : !current && !read.error && binding && !binding.failed && !binding.session ? (
          <p className={styles["muted"]}>
            可以直接写正文。想记录伏笔或人物变化时，再到“创作规则”填写本章安排。
          </p>
        ) : !current ? (
          <p role="alert">
            {read.error ? presentApiError(read.error).message : "无法核实本章安排，请重新读取。"}
          </p>
        ) : null}
        {binding?.session ? (
          <IntentPanel
            session={binding.session}
            access={access}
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
            重新读取规则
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
