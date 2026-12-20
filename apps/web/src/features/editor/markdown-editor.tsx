/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：呈现受控正文与显式源码切换，隔离加载、用户输入、选区及只读状态。
 */

"use client";

import type { Editor } from "@tiptap/core";
import * as React from "react";
import { reverseText } from "../workspace/edit-history.ts";
import { useEditHistory } from "../workspace/use-edit-history.tsx";
import { CopyText } from "../versions/copy-text.tsx";
import { EditorToolbar } from "./editor-toolbar.tsx";
import { checkDraftText } from "./draft-text.ts";
import { openMarkdown, type MarkdownDocument } from "./markdown.ts";
import { mountRichText, type RichDocument } from "./rich-text.ts";
import styles from "./markdown-editor.module.css";

export interface MarkdownEditorProps {
  readonly value: string;
  readonly onChange: (markdown: string) => void;
  readonly mode?: "edit" | "read-only";
  readonly error?: string | null;
}

function RichSurface(
  props: Readonly<{
    initial: RichDocument;
    active: boolean;
    change: (value: string) => void;
    reject: (reason: string) => void;
  }>
): React.ReactElement {
  const container = React.useRef<HTMLDivElement>(null);
  const [editor, setEditor] = React.useState<Editor | null>(null);
  const [, redraw] = React.useReducer((v: number) => v + 1, 0);
  const latest = React.useRef(props);
  React.useLayoutEffect(() => {
    latest.current = props;
  });
  const { initial } = props;
  React.useLayoutEffect(() => {
    const element = container.current;
    if (!element) return;
    const instance = mountRichText(element, initial, {
      active: () => latest.current.active,
      change: (value) => {
        latest.current.change(value);
      },
      reject: (message) => {
        latest.current.reject(message);
      },
      redraw
    });
    setEditor(instance);
    return () => {
      instance.destroy();
    };
  }, [initial]);
  return (
    <div hidden={!props.active} className={styles["surface"]}>
      {editor && !editor.isDestroyed ? <EditorToolbar editor={editor} /> : null}
      <div ref={container} className={styles["rich"]} />
    </div>
  );
}

interface View {
  readonly value: string;
  readonly mode: NonNullable<MarkdownEditorProps["mode"]>;
  readonly initial: MarkdownDocument | null;
  readonly sourceOrigin: string | null;
  readonly warning: string | null;
}

function start(value: string, mode: View["mode"]): View {
  const initial = openMarkdown(value);
  return { value, mode, initial, sourceOrigin: initial.kind === "source" ? value : null, warning: null };
}

function textareaText(value: string): string {
  // HTML textarea 的 value 总是 LF。原文与撤销目标仍按未经浏览器折叠的字节保存。
  return value.replace(/\r\n?/gu, "\n");
}

// 只替换实际变动的区间。浏览器将 CRLF 和单独的 CR 都显示成一个 LF，
// 用原文两端定位未变的部分，避免修改末段时连带改写前面的公式或代码。
function sourceEdit(value: string, next: string, origin: string): string {
  if (next === textareaText(origin)) return origin;
  if (!value.includes("\r")) return next;
  let left = 0;
  let start = 0;
  while (left < value.length && (value[left] === "\r" ? "\n" : value[left]) === next[start]) {
    left += value.startsWith("\r\n", left) ? 2 : 1;
    start++;
  }
  let right = value.length;
  let end = next.length;
  while (right > left && end > start) {
    const last = value[right - 1];
    if ((last === "\r" ? "\n" : last) !== next[end - 1]) break;
    right -= value.endsWith("\r\n", right) ? 2 : 1;
    end--;
  }
  const tail = next.slice(start, end) + value.slice(right);
  // 两个独立换行在编辑后相邻时，不能意外合并成一个 CRLF。
  const split = value[left - 1] === "\r" && tail.startsWith("\n") ? "\n" : "";
  return value.slice(0, left) + split + tail;
}

// Chromium 145 在自动折行的超长单段中替换一个字也会终止页面。只切换显示方式，不在原文里插入换行。
function hasLongLine(value: string): boolean {
  const limit = 16_384;
  for (let start = 0; start + limit < value.length;) {
    const end = value.indexOf("\n", start);
    if (end < 0 || end - start > limit) return true;
    start = end + 1;
  }
  return false;
}

function SourceInput({
  value,
  sourceOrigin,
  longLine,
  commit,
  reject
}: Readonly<{
  value: string;
  sourceOrigin: string | null;
  longLine: boolean;
  commit: (value: string) => void;
  reject: (reason: string) => void;
}>): React.ReactElement | null {
  const { record, bind, controls } = useEditHistory(
    null,
    value,
    sourceOrigin !== null,
    (next) => {
      commit(next);
      return next;
    },
    reverseText
  );
  // 只看另一视图时沿用同一份输入。捕获器放在父级，防止历史事件再进入同一文本框的 onChange。
  if (sourceOrigin === null) return null;
  return (
    <div {...bind} className={styles["editor"]}>
      {controls}
      <textarea
        className={styles["source"]}
        wrap={longLine ? "off" : "soft"}
        aria-label="Markdown 源码"
        spellCheck={false}
        value={textareaText(value)}
        onPaste={(event) => {
          const field = event.currentTarget;
          const paste = textareaText(event.clipboardData.getData("text/plain"));
          const text =
            field.value.slice(0, field.selectionStart) + paste + field.value.slice(field.selectionEnd);
          const issue = checkDraftText(sourceEdit(value, text, sourceOrigin));
          if (issue) {
            event.preventDefault();
            reject(issue);
          }
        }}
        onChange={(event) => {
          const next = event.currentTarget.value;
          const raw = sourceEdit(value, next, sourceOrigin);
          const issue = checkDraftText(raw);
          if (issue) reject(issue);
          else record(raw);
        }}
      />
    </div>
  );
}

export function MarkdownEditor({
  value,
  onChange,
  mode = "edit",
  error
}: MarkdownEditorProps): React.ReactElement | null {
  const [view, setView] = React.useState(() => start(value, mode));
  // 同一次 React 提交前可能收到多次编辑器事务（如输入后立即撤销）。按上次通知去重。
  const notified = React.useRef(value);
  React.useLayoutEffect(() => {
    notified.current = value;
  });
  const { initial, sourceOrigin, warning } = view;
  const source = sourceOrigin !== null;
  const longLine = hasLongLine(value);
  const preview = React.useMemo(() => initial ?? openMarkdown(value), [value, initial]);
  // 父组件换稿或拒绝了输入时，旧编辑器、历史和提示一同丢弃。正常回显保留原选区和撤销栈。
  if (view.value !== value || view.mode !== mode) {
    // 仅因读回核实而短暂只读时，保留作者的源码选择。富文本须按最新正文重建。
    setView(
      view.value === value && source ? { ...view, mode, initial: null, warning: null } : start(value, mode)
    );
    return null;
  }
  function reject(reason: string): void {
    setView((previous) => ({ ...previous, warning: reason }));
  }
  function commit(next: string): void {
    // 仅未修改源码时可复用隐藏的编辑器。源码一旦接手，即使撤销到相同字符串也要用当前值重建。
    setView((previous) => ({
      ...previous,
      value: next,
      initial: source ? null : previous.initial,
      warning: null
    }));
    if (next !== notified.current) {
      notified.current = next;
      onChange(next);
    }
  }
  const problem = error ? (
    <p className={styles["error"]} role="alert">
      {error}
    </p>
  ) : null;
  if (mode === "read-only" || preview.kind === "read-only") {
    return (
      <section className={styles["editor"]} data-long-line={longLine} aria-label="只读正文">
        <div className={styles["header"]}>
          <p role="status">
            {preview.kind === "read-only" ? preview.reason : ""}正文只读，可以查看或复制原文。
          </p>
          <CopyText text={value} label="复制原文" />
        </div>
        {problem}
        <pre className={styles["source"]} tabIndex={0}>
          {value}
        </pre>
      </section>
    );
  }
  return (
    <section className={styles["editor"]} data-long-line={longLine} aria-label="正文编辑">
      <div className={styles["header"]}>
        <strong>{source ? "Markdown 源码" : "正文"}</strong>
        <button
          type="button"
          aria-pressed={source}
          disabled={source && preview.kind !== "rich"}
          onClick={() => {
            if (!source) setView({ ...view, sourceOrigin: value, warning: null });
            else if (preview.kind === "rich")
              setView({ ...view, initial: preview, sourceOrigin: null, warning: null });
          }}
        >
          {source ? "切换到富文本" : "查看源码"}
        </button>
      </div>
      {problem}
      {warning ? (
        <p role="alert" className={styles["error"]}>
          {warning}本次输入未应用，已保留此前内容。
        </p>
      ) : null}
      {initial?.kind === "rich" ? (
        <RichSurface initial={initial} active={!source} change={commit} reject={reject} />
      ) : null}
      {source ? (
        <>
          {preview.kind !== "rich" ? (
            <p role="status" className={styles["hint"]}>
              {preview.reason}已保留原文，仅可编辑源码。移除不支持的结构后，可手动切换到富文本。
            </p>
          ) : null}
          {longLine ? (
            <p className={styles["hint"]}>源码含有超长行，已保留原始行，可在输入框内横向滚动。</p>
          ) : null}
        </>
      ) : null}
      <SourceInput
        value={value}
        sourceOrigin={sourceOrigin}
        longLine={longLine}
        commit={commit}
        reject={reject}
      />
    </section>
  );
}
