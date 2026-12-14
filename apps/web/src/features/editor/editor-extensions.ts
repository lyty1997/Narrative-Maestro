/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：限定 TipTap 作者模式的节点与快捷键，保留换行和嵌套代码语义。
 */

import { Extension, type Extensions } from "@tiptap/core";
import { Code } from "@tiptap/extension-code";
import { closeHistory } from "@tiptap/pm/history";
import { StarterKit } from "@tiptap/starter-kit";

const markdownAttributes = Extension.create({
  name: "markdownAttributes",
  dispatchTransaction({ transaction, next }) {
    // 普通连续输入按次撤销。输入法的同一组合过程仍交给 ProseMirror 合并。
    if (transaction.docChanged && transaction.getMeta("composition") === undefined) closeHistory(transaction);
    next(transaction);
  },
  addGlobalAttributes() {
    return [
      { types: ["hardBreak"], attributes: { soft: { default: false, rendered: false } } },
      { types: ["bulletList", "orderedList"], attributes: { tight: { default: true, rendered: false } } },
      // 相邻但不同标记的两个列表不能在下一次解析时合并。
      { types: ["bulletList"], attributes: { bullet: { default: "*", rendered: false } } },
      { types: ["orderedList"], attributes: { delimiter: { default: ".", rendered: false } } }
    ];
  }
});

export function editorExtensions(): Extensions {
  return [
    StarterKit.configure({
      heading: { levels: [1, 2, 3, 4] },
      strike: false,
      underline: false,
      trailingNode: false,
      code: false,
      link: { openOnClick: false, autolink: false, linkOnPaste: false }
    }),
    // 内联代码默认排他，会吃掉包裹它的链接或强调。序列化时它必须是最内层标记。
    Code.extend({ excludes: "", priority: 50 }),
    markdownAttributes
  ];
}
