/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在进入富文本前检查原文和完整标记流，按共享草稿上限与可逆性选择编辑面。
 */

import { getSchema } from "@tiptap/core";
import type { Node as EditorNode } from "@tiptap/pm/model";
import MarkdownIt, { type Token } from "markdown-it";
import { MarkdownParser } from "prosemirror-markdown";
import { checkDraftText } from "./draft-text.ts";
import { editorExtensions } from "./editor-extensions.ts";
import { authorMarkdown, guardedMarkdown } from "./markdown-format.ts";

export type MarkdownDocument =
  | { readonly kind: "rich"; readonly source: string; readonly doc: EditorNode }
  | { readonly kind: "source" | "read-only"; readonly source: string; readonly reason: string };

class UnsupportedMarkdown extends Error {}
function unsupported(): never {
  throw new UnsupportedMarkdown();
}

// HTML 仅用于识别标记，不渲染。检查发生在 ProseMirror 构造节点之前，代码中的符号是原文。
const tokenizer = new MarkdownIt("commonmark", { html: true }).enable(["table", "strikethrough"]);
// 行内脚注可能含有链接、代码及转义的右括号。沿用分词器的标签边界，在普通链接吞掉括号前检查。
tokenizer.inline.ruler.before("link", "author_inline_note", (state, silent) => {
  if (
    !silent &&
    state.src.startsWith("^[", state.pos) &&
    state.md.helpers.parseLinkLabel(state, state.pos + 1) >= 0
  )
    unsupported();
  return false;
});
tokenizer.core.ruler.before("strip_references", "author_blocks", (state) => {
  let definitions = 0;
  for (const token of state.tokens) {
    // 引用和列表项进入下一层块解析时，markdown-it 会在上限处跳过余下正文。
    // 段落的 inline 标记也能达到同一深度，但不会再进入块解析。
    if (
      (token.type === "blockquote_open" || token.type === "list_item_open") &&
      token.level + 1 >= state.md.options.maxNesting
    )
      unsupported();
    if (token.type === "reference_definition") definitions++;
  }
  // 同名定义只有第一份进入引用表，移除定义标记后就无法发现被覆盖的原文。
  if (definitions !== Object.keys(state.env.references ?? {}).length) unsupported();
});
function hasFrontMatter(source: string): boolean {
  const opening = /^\uFEFF?---[ \t]*\n/u.exec(source);
  if (!opening) return false;
  const rest = source.slice(opening[0].length);
  const end = /^(?:---|\.\.\.)[ \t]*$/mu.exec(rest);
  // 未写完的头部仍保护紧跟起始行的字段，但不能把分隔线后任意段落中的冒号当成元数据。
  if (!end) return /^[^\n:]+:\s/u.test(rest);
  // 只检查头部，跳过首字段前的注释和空行。普通分隔线之间的正文仍可编辑。
  const fields = rest.slice(0, end.index).replace(/^(?:[ \t]*(?:#[^\n]*)?\n)*/u, "");
  if (!fields) return !/^[ \t]*\n/u.test(rest);
  return /^[^\n]+:(?:\s|$)/u.test(fields) || /^\{[^}]*:/u.test(fields);
}

const extension = /(?:^|\n)\s*(?:\[[xX ]\](?:\s|$)|:{2,}|\$\$)|\[\^|\[\[|\{\{/u;
// 公式可跨行内格式及软换行。单美元符号须贴着公式，结束符后不能是金额数字。
const pairedExtension = /\{[.#][^{}\n]+\}|\$\$[^$]+\$\$|\$[^\s$](?:[^$]*[^\s$])?\$(?!\d)|==[^=\n]+==/u;
// 在转义和实体还未并入纯文本时识别扩展，避免把作者明确转义的符号误判成扩展。
tokenizer.core.ruler.before("text_join", "author_markdown", (state) => {
  const usedLabels = new Set<string>();
  if (hasFrontMatter(state.src)) unsupported();
  for (const token of state.tokens) {
    if (token.type === "heading_open" && !/^h[1-4]$/u.test(token.tag)) unsupported();
    if (token.type !== "inline") continue;
    const children = token.children ?? [];
    const marks = new Set<string>();
    let inlineMath = false;
    let displayMath = false;
    let inline = "";
    for (const [index, child] of children.entries()) {
      if (child.type === "text" && extension.test(child.content)) unsupported();
      // CommonMark 将 TeX 定界符当作标点转义。只配对同一段内真实的转义，
      // 不能把代码、字符引用或已经转义的反斜杠当成公式。
      if (child.type === "text_special" && child.info === "escape") {
        if (child.markup === "\\(") inlineMath = true;
        if (child.markup === "\\[") displayMath = true;
        if ((inlineMath && child.markup === "\\)") || (displayMath && child.markup === "\\]")) unsupported();
      }
      // 成对定界符可能分处强调或链接两侧。为标记、代码、转义及实体留占位，避免拼出新的定界符。
      inline += child.type === "text" ? child.content : child.tag === "br" ? "\n" : "\uFFFC";
      // ProseMirror 按类型保存标记，嵌套的强调或自动链接会覆盖外层。建树后再往返已无法发现。
      if (child.nesting === 1) {
        if (marks.has(child.tag)) unsupported();
        marks.add(child.tag);
      } else if (child.nesting === -1) marks.delete(child.tag);
      if (child.type === "link_open") {
        if (children[index + 1]?.type === "link_close") unsupported();
        // 仅引用式链接有解析器规范化过的标签。相同 URL 的行内链接不能证明定义已使用。
        const label = child.meta?.["label"];
        if (typeof label === "string") usedLabels.add(label);
      }
    }
    if (pairedExtension.test(inline)) unsupported();
  }
  // 未引用的定义会被分词器直接省去。脚注也可能被解释成普通引用链接。
  for (const key of Object.keys(state.env.references ?? {})) {
    if (key.startsWith("^") || !usedLabels.has(key)) unsupported();
  }
});

function tight(tokens: Token[], i: number): boolean {
  return tokens[i + 2]?.hidden ?? true;
}
const parser = new MarkdownParser(getSchema(editorExtensions()), tokenizer, {
  paragraph: { block: "paragraph" },
  blockquote: { block: "blockquote" },
  heading: { block: "heading", getAttrs: (t) => ({ level: Number(t.tag.slice(1)) }) },
  hr: { node: "horizontalRule" },
  list_item: { block: "listItem" },
  bullet_list: {
    block: "bulletList",
    getAttrs: (t, tokens, i) => ({ bullet: t.markup, tight: tight(tokens, i) })
  },
  ordered_list: {
    block: "orderedList",
    getAttrs: (t, tokens, i) => ({
      start: Number(t.attrGet("start") ?? 1),
      delimiter: t.markup,
      tight: tight(tokens, i)
    })
  },
  code_block: { block: "codeBlock" },
  fence: { block: "codeBlock", getAttrs: (t) => ({ language: t.info.trim() || null }) },
  hardbreak: { node: "hardBreak" },
  softbreak: { node: "hardBreak", attrs: { soft: true } },
  em: { mark: "italic" },
  strong: { mark: "bold" },
  code_inline: { mark: "code" },
  link: { mark: "link", getAttrs: (t) => ({ href: t.attrGet("href"), title: t.attrGet("title") }) }
});

// 界面保有插入点用的空段、末尾换行和从上下文继承的换行标记。它们不增加 Markdown 正文。
function contentOf(node: EditorNode): readonly EditorNode[] {
  const children = node.content.content.filter((item) => item.type.name !== "paragraph" || item.content.size);
  while (children.at(-1)?.type.name === "hardBreak") children.pop();
  return children;
}

// 比对实际正文、块顺序、层级与文内格式。来自粘贴的 DOM class、target 等展示属性不写入 Markdown。
function represents(a: EditorNode, b: EditorNode): boolean {
  if (a.type.name !== b.type.name || a.text !== b.text) return false;
  if (a.isText)
    return (
      a.marks.length === b.marks.length &&
      a.marks.every((m, i) => {
        const other = b.marks[i];
        if (m.type.name !== other?.type.name) return false;
        return (
          m.type.name !== "link" ||
          (m.attrs["href"] === other.attrs["href"] && m.attrs["title"] === other.attrs["title"])
        );
      })
    );
  if (a.type.name === "hardBreak") return a.attrs["soft"] === b.attrs["soft"];
  for (const key of ["level", "start", "language"]) if (a.attrs[key] !== b.attrs[key]) return false;
  const left = contentOf(a);
  const right = contentOf(b);
  return (
    left.length === right.length &&
    left.every((child, index) => {
      const match = right[index];
      return !!match && represents(child, match);
    })
  );
}

export function serializeMarkdown(doc: EditorNode): string | null {
  for (const serializer of [authorMarkdown, guardedMarkdown]) {
    const markdown = serializer.serialize(doc);
    try {
      const next = parser.parse(markdown);
      if (doc.type.schema === parser.schema ? doc.eq(next) : represents(doc, next)) return markdown;
    } catch {
      // 某些选区组合与扩展语法有歧义，若两种标准写法都不保真，保留编辑前的值。
    }
  }
  return null;
}

export function openMarkdown(source: string): MarkdownDocument {
  const issue = checkDraftText(source);
  if (issue) return { kind: "read-only", source, reason: issue };
  try {
    const doc = parser.parse(source);
    doc.check();
    // 检查转换结果只用于证明可逆。打开、聚焦与切换视图始终交还原始字符串。
    if (serializeMarkdown(doc) === null) unsupported();
    return { kind: "rich", doc, source };
  } catch (error) {
    const reason =
      error instanceof UnsupportedMarkdown ||
      (error instanceof Error && error.message.includes("not supported by Markdown parser"))
        ? "含有暂不支持的 Markdown 结构。"
        : "无法安全转换这份 Markdown。";
    return { kind: "source", source, reason };
  }
}
