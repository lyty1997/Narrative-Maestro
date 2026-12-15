/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：适配 ProseMirror 的 Markdown 输出，保留列表起点、代码空格、围栏与换行。
 */

import { defaultMarkdownSerializer, MarkdownSerializer } from "prosemirror-markdown";

function rule<T>(rules: Record<string, T>, name: string): T {
  const result = rules[name];
  if (!result) throw new Error("缺少 Markdown 输出规则 " + name);
  return result;
}

const { nodes, marks } = defaultMarkdownSerializer;
const tick = "`";
function delimiter(text: string, minimum: number, token = tick): string {
  let length = minimum;
  for (const group of text.matchAll(token === tick ? /`+/gu : /~+/gu))
    length = Math.max(length, group[0].length + 1);
  return token.repeat(length);
}
function inline(text: string, opening: boolean): string {
  const fence = delimiter(text, 1);
  // CommonMark 会剥掉两端各一个空格，只有纯空格片段例外。
  const pad =
    text.startsWith(tick) ||
    text.endsWith(tick) ||
    (text.startsWith(" ") && text.endsWith(" ") && /[^ ]/u.test(text));
  return pad ? (opening ? fence + " " : " " + fence) : fence;
}

// ProseMirror 默认把普通方括号写成 \[...\]，重开时与 TeX 公式无法区分。
// 只处理已转义的文本，不改动链接语法、目标地址或代码。
function literalBrackets(escaped: string): string {
  return escaped.replaceAll("\\[", "&#91;").replaceAll("\\]", "&#93;");
}

export const authorMarkdown = new MarkdownSerializer(
  {
    paragraph: rule(nodes, "paragraph"),
    heading: rule(nodes, "heading"),
    blockquote: rule(nodes, "blockquote"),
    horizontalRule: rule(nodes, "horizontal_rule"),
    listItem(state, node, parent) {
      // TipTap 要求列表项先有段落，分隔线等块起始的项目会自动补空段。写出这段会把块移出列表。
      const first = node.firstChild;
      const synthetic =
        first?.type.name === "paragraph" &&
        !first.content.size &&
        node.childCount > 1 &&
        node.child(1).type.name !== "paragraph";
      node.forEach((child, _, index) => {
        if (index === 0 && synthetic) return;
        // 紧凑项里的代码块和引文前不插空行，否则 Markdown 会把整组项目改成松散列表。
        if (
          index === 0 &&
          parent.attrs["tight"] === true &&
          node.childCount > 1 &&
          child.type.name === "paragraph"
        ) {
          state.renderInline(child);
          state.write("\n");
        } else state.render(child, node, index);
      });
    },
    bulletList: rule(nodes, "bullet_list"),
    orderedList(state, node) {
      const start = Number(node.attrs["start"]);
      const width = String(start + node.childCount - 1).length;
      const suffix = node.attrs["delimiter"] === ")" ? ") " : ". ";
      state.renderList(node, " ".repeat(width + 2), (i) => String(start + i).padStart(width) + suffix);
    },
    hardBreak(state, node, parent, index) {
      if (index === parent.childCount - 1) {
        state.text("  \n", false);
        return;
      }
      state.text(node.attrs["soft"] === true ? "\n" : "\\\n", false);
    },
    codeBlock(state, node) {
      const info = String(node.attrs["language"] ?? "");
      const text = node.textContent;
      const fence = delimiter(text, 3, info.includes(tick) ? "~" : tick);
      state.write(fence + info + "\n");
      state.text(text, false);
      state.write("\n");
      state.write(fence);
      state.closeBlock(node);
    },
    text(state, node, parent, index) {
      const afterBreak = index > 0 && parent.child(index - 1).type.name === "hardBreak";
      const atStart = afterBreak || (index === 0 && parent.type.name === "paragraph");
      const value = node.textContent;
      const tail =
        parent.type.name === "heading" && index === parent.childCount - 1 && /(?:^|[ \t])#+$/u.test(value);
      const brackets =
        value.includes("[") &&
        !node.marks.some((m) => m.type.name === "link" && !m.attrs["title"] && m.attrs["href"] === value);
      if (brackets || tail || afterBreak || (atStart && /^\d{1,9}\)\s/u.test(value))) {
        // 内联渲染默认只转义段首。软硬换行后也不能把普通字符变成新标题、引用或列表。
        let escaped = state.esc(value, atStart);
        if (atStart) escaped = escaped.replace(/^(\d{1,9})\)(?=\s)/u, "$1\\)");
        if (tail) escaped = escaped.slice(0, -1) + "\\#";
        state.text(literalBrackets(escaped), false);
      } else rule(nodes, "text")(state, node, parent, index);
    }
  },
  {
    bold: rule(marks, "strong"),
    italic: rule(marks, "em"),
    link: rule(marks, "link"),
    code: {
      open: (_state, _mark, parent, i) => inline(parent.child(i).textContent, true),
      close: (_state, _mark, parent, i) => inline(parent.child(i - 1).textContent, false),
      escape: false
    }
  },
  {
    hardBreakNodeName: "hardBreak",
    // 防止字面量在下一轮变成 HTML 或再次被当作字符引用解释。
    escapeExtraCharacters: /[<$]|&(?=#?\w+;)/gu
  }
);

// Markdown 的强调符对两侧空白与标点有要求。普通规则会为「盆。**灯」补空格。
// 仅在普通写法不能还原时，使用标准字符引用保护边界，斜体改用下划线以区分交叉标记。
function reference(character: string): string {
  return "&#" + String(character.codePointAt(0)) + ";";
}

export const guardedMarkdown = new MarkdownSerializer(
  {
    ...authorMarkdown.nodes,
    text(state, node, parent, index) {
      const value = node.textContent;
      const emphasis = (i: number): boolean =>
        i >= 0 &&
        i < parent.childCount &&
        parent.child(i).marks.some((mark) => mark.type.name === "bold" || mark.type.name === "italic");
      const both = emphasis(index);
      const protectStart = both || emphasis(index - 1) || /^\s/u.test(value);
      const protectEnd = both || emphasis(index + 1) || /\s$/u.test(value);
      if (!protectStart && !protectEnd) {
        rule(authorMarkdown.nodes, "text")(state, node, parent, index);
        return;
      }
      const first = protectStart ? (/^./u.exec(value)?.[0] ?? "") : "";
      const last = protectEnd && value.length > first.length ? (/.$/u.exec(value)?.[0] ?? "") : "";
      const inner = state.esc(
        value.slice(first.length, value.length - last.length),
        !first && index === 0 && parent.type.name === "paragraph"
      );
      state.text(
        (first ? reference(first) : "") + literalBrackets(inner) + (last ? reference(last) : ""),
        false
      );
    }
  },
  {
    ...authorMarkdown.marks,
    italic: { open: "_", close: "_", mixable: true }
  },
  authorMarkdown.options
);
