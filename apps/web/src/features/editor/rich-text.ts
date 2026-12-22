/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：只在已挂载的作者编辑面内运行 TipTap，在事务应用前核对全部 Markdown 写入。
 */

import { Editor, type JSONContent } from "@tiptap/core";
import { Plugin } from "@tiptap/pm/state";
import type { Node as EditorNode } from "@tiptap/pm/model";
import { editorExtensions } from "./editor-extensions.ts";
import { checkDraftText } from "./draft-text.ts";
import { serializeMarkdown, type MarkdownDocument } from "./markdown.ts";

export type RichDocument = Extract<MarkdownDocument, { kind: "rich" }>;

interface InputHandlers {
  readonly active: () => boolean;
  readonly change: (value: string) => void;
  readonly reject: (reason: string) => void;
  readonly redraw: () => void;
}

export function mountRichText(element: HTMLElement, initial: RichDocument, handlers: InputHandlers): Editor {
  // 加载依据和本次候选值只属于当前实例，换稿时连同撤销栈一并销毁。
  const prepared = new WeakMap<EditorNode, string>();
  const editor = new Editor({
    element,
    extensions: editorExtensions(),
    content: initial.doc.toJSON() as JSONContent,
    enableContentCheck: true,
    injectCSS: false,
    enablePasteRules: false,
    editorProps: {
      attributes: { role: "textbox", "aria-multiline": "true", "aria-label": "正文编辑区", lang: "zh-CN" },
      handlePaste(_view, event) {
        const data = event.clipboardData;
        if (!data) return false;
        // 其余 Word / Docs 富文本交给 ProseMirror 按允许的节点、标记与样式解析。
        if (
          data.files.length ||
          /<(?:table|img|video|audio|iframe|svg|math)\b/iu.test(data.getData("text/html"))
        ) {
          handlers.reject("这里暂不支持粘贴表格、图片或影音。要粘贴原文，请先点「显示格式标记」。");
          return true;
        }
        return false;
      }
    },
    onTransaction: () => {
      handlers.redraw();
    },
    onUpdate: ({ editor: instance }) => {
      const value = prepared.get(instance.state.doc);
      if (value !== undefined && handlers.active()) handlers.change(value);
    }
  });
  const original = editor.state.doc;
  editor.registerPlugin(
    new Plugin({
      filterTransaction(transaction) {
        if (!transaction.docChanged) return true;
        if (!handlers.active()) return false;
        const doc = transaction.doc;
        // 选区和焦点不触及正文。撤销到同一棵树时交还最初字节，保留 CRLF 和原标记。
        const markdown = doc.eq(original) ? initial.source : serializeMarkdown(doc);
        if (markdown === null) {
          handlers.reject("这种格式无法原样保存。请点「显示格式标记」后再修改。");
          return false;
        }
        const issue = checkDraftText(markdown);
        if (issue) {
          handlers.reject(issue);
          return false;
        }
        prepared.set(doc, markdown);
        return true;
      }
    })
  );
  return editor;
}
