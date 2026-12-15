/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：使用编辑器原生命令控制格式、链接及本章撤销栈，保留作者选区。
 */

"use client";

import type { Editor } from "@tiptap/core";
import * as React from "react";
import styles from "./markdown-editor.module.css";

function LinkControls({ editor }: { readonly editor: Editor }): React.ReactElement {
  const [link, setLink] = React.useState<string | null>(null);
  const [invalid, setInvalid] = React.useState(false);
  const input = React.useRef<HTMLInputElement>(null);
  const editing = link !== null;
  const linked = editor.isActive("link");
  React.useLayoutEffect(() => {
    if (editing) input.current?.focus();
  }, [editing]);
  function close(): void {
    setLink(null);
    setInvalid(false);
    editor.commands.focus();
  }
  function apply(): void {
    const href = link?.trim();
    if (!href || /\s/u.test(href) || !editor.chain().extendMarkRange("link").setLink({ href }).run()) {
      setInvalid(true);
      input.current?.focus();
      return;
    }
    close();
  }
  return (
    <>
      <button
        type="button"
        aria-label="链接"
        title="为选中文字添加或修改链接"
        aria-pressed={linked}
        aria-expanded={editing}
        disabled={editor.state.selection.empty && !linked}
        onMouseDown={(e) => {
          e.preventDefault();
        }}
        onClick={() => {
          if (editing) {
            close();
            return;
          }
          const value: unknown = editor.getAttributes("link")["href"];
          setLink(typeof value === "string" ? value : "");
        }}
      >
        链接
      </button>
      {editing ? (
        <div className={styles["link"]} role="group" aria-label="设置链接">
          <label>
            链接地址
            <input
              type="text"
              inputMode="url"
              ref={input}
              value={link}
              aria-invalid={invalid}
              onChange={(e) => {
                setInvalid(false);
                setLink(e.currentTarget.value);
              }}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing) return;
                if (e.key === "Escape" || e.key === "Enter") {
                  e.preventDefault();
                  e.stopPropagation();
                  if (e.key === "Escape") close();
                  else apply();
                }
              }}
            />
          </label>
          <button type="button" onClick={apply}>
            应用链接
          </button>
          {linked ? (
            <button
              type="button"
              onClick={() => {
                editor.chain().extendMarkRange("link").unsetLink().run();
                close();
              }}
            >
              移除链接
            </button>
          ) : null}
          <button type="button" onClick={close}>
            取消
          </button>
          {invalid ? <span role="alert">请检查链接地址。</span> : null}
        </div>
      ) : null}
    </>
  );
}

const levels = [1, 2, 3, 4] as const;
export function EditorToolbar({ editor }: { readonly editor: Editor }): React.ReactElement {
  const heading = levels.find((level) => editor.isActive("heading", { level }));
  const control = (
    name: string,
    text: React.ReactNode,
    run: () => void,
    mark?: string,
    disabled = false
  ): React.ReactElement => (
    <button
      type="button"
      title={name}
      aria-label={name}
      disabled={disabled}
      aria-pressed={mark ? editor.isActive(mark) : undefined}
      onMouseDown={(e) => {
        e.preventDefault();
      }}
      onClick={run}
    >
      {text}
    </button>
  );
  return (
    <div className={styles["tools"]} role="group" aria-label="正文格式">
      <select
        aria-label="段落样式"
        value={heading ?? ""}
        onChange={(e) => {
          const level = levels.find((n) => String(n) === e.currentTarget.value);
          const commands = editor.chain().focus();
          if (level) commands.setHeading({ level }).run();
          else commands.setParagraph().run();
        }}
      >
        <option value="">正文</option>
        {levels.map((level) => (
          <option key={level} value={level}>
            标题 {level}
          </option>
        ))}
      </select>
      {control("加粗", <strong>B</strong>, () => editor.chain().focus().toggleBold().run(), "bold")}
      {control("斜体", <em>I</em>, () => editor.chain().focus().toggleItalic().run(), "italic")}
      {control("无序列表", "• 列表", () => editor.chain().focus().toggleBulletList().run(), "bulletList")}
      {control("有序列表", "1. 列表", () => editor.chain().focus().toggleOrderedList().run(), "orderedList")}
      {control("引用", "引用", () => editor.chain().focus().toggleBlockquote().run(), "blockquote")}
      {control("撤销", "↶", () => editor.chain().focus().undo().run(), undefined, !editor.can().undo())}
      {control("重做", "↷", () => editor.chain().focus().redo().run(), undefined, !editor.can().redo())}
      <details className={styles["extra"]}>
        <summary aria-label="更多格式">更多</summary>
        <div className={styles["extraTools"]}>
          {control("行内代码", "行内代码", () => editor.chain().focus().toggleCode().run(), "code")}
          {control("代码块", "代码块", () => editor.chain().focus().toggleCodeBlock().run(), "codeBlock")}
          <LinkControls editor={editor} />
          {control("分隔线", "分隔线", () => editor.chain().focus().setHorizontalRule().run())}
        </div>
      </details>
    </div>
  );
}
