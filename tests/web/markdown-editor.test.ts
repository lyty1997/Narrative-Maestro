// @vitest-environment jsdom

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：挂载实际 TipTap 核对原文、格式、粘贴、容量及换稿后的资源边界。
 */

import { createElement, StrictMode, useState } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, it, expect, vi } from "vitest";
import { MarkdownEditor } from "../../apps/web/src/features/editor/markdown-editor.tsx";
import type { mountRichText } from "../../apps/web/src/features/editor/rich-text.ts";
import { openMarkdown } from "../../apps/web/src/features/editor/markdown.ts";
import { supported, unsupported } from "../helpers/markdown-samples.ts";

afterEach(cleanup);
type NativeEditor = ReturnType<typeof mountRichText>;
const field = () => screen.getByRole("textbox", { name: "正文编辑区" });
const native = () => (field() as HTMLElement & { editor: NativeEditor }).editor;
const source = () => screen.getByRole("textbox", { name: "正文与格式标记" });
const button = (name: string) => screen.getByRole("button", { name });
const click = (name: string) => fireEvent.click(button(name));
const showSource = () => click("显示格式标记");
const showRich = () => click("返回排版视图");
const change = (value: string) => fireEvent.change(source(), { target: { value } });
const typeText = (text: string) => {
  act(() => {
    native().commands.insertContent(text);
  });
};
const all = () => {
  act(() => {
    native().commands.selectAll();
  });
};
const shortcut = (key: string, shiftKey = false) =>
  fireEvent.keyDown(field(), { ctrlKey: true, key, code: "Key" + key.toUpperCase(), shiftKey });
const paste = (text: string, html = "") =>
  fireEvent.paste(field(), {
    clipboardData: {
      files: [],
      getData: (type: string) => (type === "text/html" ? html : type === "text/plain" ? text : "")
    }
  });
const setup = (initial: string) => {
  const changes: string[] = [];
  function Parent({ locked = false }: { readonly locked?: boolean }) {
    const [value, setValue] = useState(initial);
    return createElement(MarkdownEditor, {
      value,
      mode: locked ? "read-only" : "edit",
      onChange: (input: string) => {
        changes.push(input);
        setValue(input);
      }
    });
  }
  const el = (locked = false) => createElement(StrictMode, null, createElement(Parent, { locked }));
  const view = render(el());
  return {
    ...view,
    changes,
    latest: () => changes.at(-1) ?? initial,
    lock: (flag: boolean) => {
      view.rerender(el(flag));
    }
  };
};

describe("#207 保持原始正文和作者主动切换", () => {
  it.each([
    supported.crlf,
    supported.empty,
    supported.hard,
    supported.quote,
    supported.all,
    supported.unicode
  ])("焦点及模式切换零改动 %s", (input) => {
    const { changes } = setup(input);
    const editor = native();
    act(() => {
      field().focus();
    });
    showSource();
    expect(source()).toHaveValue(input.replaceAll("\r\n", "\n"));
    showRich();
    expect(native()).toBe(editor);
    expect(changes).toEqual([]);
  });
  it("编辑后才规范化，撤销到相同树交还 CRLF、空行和原列表标记", () => {
    const original = supported.crlf + "\r\n𠮷。\r\n";
    const f = setup(original);
    typeText("夜");
    expect(f.latest()).toContain("夜甲");
    expect(f.changes).toHaveLength(1);
    const edited = f.latest();
    showSource();
    showRich();
    click("撤销");
    expect(f.latest()).toBe(original);
    click("重做");
    expect(f.latest()).toBe(edited);
    expect(f.changes).toEqual([edited, original, edited]);
  });
  it.each([unsupported.html, unsupported.table, unsupported.wiki, unsupported.ext, unsupported.task])(
    "不支持结构保留到明确移除后再切换 %s",
    (input) => {
      const initial = input + "\r\n正文\r\n";
      const f = setup(initial);
      expect(source()).toHaveValue(initial.replaceAll("\r\n", "\n"));
      expect(f.container.querySelector("[contenteditable]")).toBeNull();
      expect(screen.getByRole("status")).toHaveTextContent("原文保留了格式标记");
      expect(button("返回排版视图")).toBeDisabled();
      showRich();
      expect(f.changes).toEqual([]);
      change(input + "\n夜色");
      // textarea 只回送 LF，原有结构与后文之间的 CRLF 没有被编辑。
      expect(f.latest()).toBe(input + "\r\n夜色");
      expect(button("返回排版视图")).toBeDisabled();
      change("**夜色**\n");
      expect(button("返回排版视图")).toBeEnabled();
      expect(f.container.querySelector("[contenteditable]")).toBeNull();
      showRich();
      expect(field().querySelector("strong")).toHaveTextContent("夜色");
      expect(f.changes).toHaveLength(2);
    }
  );
  it.each([unsupported.truncatedQuote, unsupported.truncatedList, unsupported.unusedWithInline])(
    "编辑首段不丢失后续原文 %s",
    (tail) => {
      const input = "首段\n\n" + tail;
      const f = setup(input);
      if (screen.queryByRole("textbox", { name: "正文编辑区" })) typeText("新");
      else change("新" + input);
      expect(f.latest()).toBe("新" + input);
      expect(button("返回排版视图")).toBeDisabled();
    }
  );
  it("未触及嵌套上限的引文仍可富文本编辑", () => {
    const f = setup(supported.deepQuote);
    typeText("新");
    expect(f.latest()).toBe("新" + supported.deepQuote);
  });
  it.each([
    unsupported.nestedStrong,
    unsupported.nestedEm,
    unsupported.nestedMixed,
    unsupported.nestedLink,
    unsupported.nestedAutoLink,
    unsupported.yamlComment,
    unsupported.mathEmphasis,
    unsupported.texInline,
    unsupported.texMarkup,
    unsupported.texDisplay,
    unsupported.inlineNote,
    unsupported.formattedNote,
    unsupported.markedEmphasis,
    unsupported.attrEmphasis
  ])("仅修改第二段时保全首段未支持的标记 %s", (first) => {
    const original = first + "\n\n末段";
    const f = setup(original);
    if (screen.queryByRole("textbox", { name: "正文编辑区" })) {
      act(() => {
        native().commands.setTextSelection(native().state.doc.content.size - 1);
      });
      typeText("新");
    } else change(original + "新");
    expect(f.latest()).toBe(original + "新");
    expect(button("返回排版视图")).toBeDisabled();
  });
  it("源码可清空为字符串，撤回到原始文字恢复原始行尾", () => {
    const f = setup(supported.crlf);
    showSource();
    change("");
    expect(f.changes).toEqual([""]);
    change(supported.crlf.replaceAll("\r\n", "\n"));
    expect(f.latest()).toBe(supported.crlf);
    showRich();
    expect(field().querySelector("ul")).not.toBeNull();
  });
  it("源码连续修改不同段落，只改变编辑范围内的换行", () => {
    const formula = "公式 \\(a+b\\)\r\n";
    const original = formula + "\r\n中段\r尾段\n𠮷\r\n";
    const f = setup(original);
    change("新" + original);
    expect(f.latest()).toBe("新" + original);
    change("新" + original.replace("中段", "中\n间"));
    expect(f.latest()).toBe("新" + formula + "\r\n中\n间\r尾段\n𠮷\r\n");
    change(original);
    expect(f.latest()).toBe(original);
  });
  it("删除两种换行之间的文字仍保留两次换行", () => {
    const f = setup("^[注释]\r中段\n尾段");
    change("^[注释]\n\n尾段");
    expect(f.latest()).toBe("^[注释]\r\n\n尾段");
    expect(source()).toHaveValue("^[注释]\n\n尾段");
  });
  it("源码按保留 CRLF 后的实际长度校验粘贴，恰好达到上限仍可替换一个字", () => {
    const prefix = unsupported.texDisplay + "\r\n";
    const full = prefix + "字".repeat(500_000 - prefix.length);
    const f = setup(full);
    const field = source() as HTMLTextAreaElement;
    field.setSelectionRange(field.value.length - 1, field.value.length);
    expect(fireEvent.paste(field, { clipboardData: { getData: () => "𠮷字" } })).toBe(false);
    expect(f.changes).toEqual([]);
    expect(fireEvent.paste(field, { clipboardData: { getData: () => "𠮷" } })).toBe(true);
    change(field.value.slice(0, -1) + "𠮷");
    expect(f.latest() === full.slice(0, -1) + "𠮷").toBe(true);
  });
  it("源码添加表格即销毁富文本，回到纯文本后需明确进入", () => {
    const f = setup("文字");
    const editor = native();
    showSource();
    expect(source()).toHaveAttribute("wrap", "soft");
    change(unsupported.table);
    expect(editor.isDestroyed).toBe(true);
    expect(button("返回排版视图")).toBeDisabled();
    change("");
    expect(f.latest()).toBe("");
    showRich();
    expect(field().textContent).toBe("");
  });
});

describe("#207 命令和剪贴板", () => {
  it.each([
    ["加粗", "**雨**"],
    ["斜体", "*雨*"],
    ["行内代码", "`雨`"],
    ["引用", "> 雨"],
    ["无序列表", "* 雨"],
    ["有序列表", "1. 雨"],
    ["代码块", "```\n雨\n```"]
  ])("工具栏 %s 仅应用当前格式", (name, expected) => {
    const f = setup("雨");
    all();
    click(name);
    expect(f.latest()).toBe(expected);
    expect(openMarkdown(f.latest()).kind).toBe("rich");
    click("撤销");
    expect(f.latest()).toBe("雨");
  });
  it.each([1, 2, 3, 4])("标题 %i 与正文", (n) => {
    const f = setup("桥");
    const pick = (value: string) =>
      fireEvent.change(screen.getByLabelText("段落样式"), { target: { value } });
    pick(String(n));
    expect(f.latest()).toBe("#".repeat(n) + " 桥");
    pick("");
    expect(f.latest()).toBe("桥");
  });
  it("空文档添加分隔线", () => {
    const f = setup("");
    click("分隔线");
    expect(f.latest()).toContain("---");
    expect(field().querySelector("hr")).not.toBeNull();
  });
  it("链接只用于选区，支持添加、更改、移除", () => {
    const f = setup("桥");
    expect(button("链接")).toBeDisabled();
    all();
    click("链接");
    fireEvent.change(screen.getByLabelText("链接地址"), { target: { value: "https://example.org/x" } });
    click("应用链接");
    expect(f.latest()).toBe("[桥](https://example.org/x)");
    click("链接");
    fireEvent.change(screen.getByLabelText("链接地址"), { target: { value: "https://example.org/y" } });
    click("应用链接");
    expect(f.latest()).toBe("[桥](https://example.org/y)");
    click("链接");
    click("移除链接");
    expect(f.latest()).toBe("桥");
  });
  it("原生键盘加粗、斜体、撤销及重做", () => {
    const f = setup("雨");
    all();
    shortcut("b");
    expect(f.latest()).toBe("**雨**");
    shortcut("i");
    expect(f.latest()).toBe("***雨***");
    shortcut("z");
    expect(f.latest()).toBe("**雨**");
    shortcut("y");
    expect(f.latest()).toBe("***雨***");
  });
  it.each([
    ["Word", '<p class="MsoNormal"><b>加粗</b><i>倾斜</i>正文</p>'],
    [
      "Docs",
      '<b style="font-weight:normal"><span style="font-weight:700">加粗</span><span style="font-style: italic">倾斜</span><span>正文</span></b>'
    ]
  ])("常见 %s 样式粘贴转为限定语义", (_label, html) => {
    const f = setup("");
    paste("加粗倾斜正文", html);
    expect(field().querySelector("strong")).toHaveTextContent("加粗");
    expect(field().querySelector("em")).toHaveTextContent("倾斜");
    expect(f.latest()).not.toMatch(/<[^>]*>/u);
    expect(openMarkdown(f.latest()).kind).toBe("rich");
  });
  it("粘贴表格明确告知未写入", () => {
    const f = setup("留在这里");
    paste("首行", "<table><tr><td>首行</td></tr></table>");
    expect(screen.getByRole("alert")).toHaveTextContent("本次输入未应用");
    expect(f.changes).toEqual([]);
  });
});

describe("#207 原子拒绝越界输入和只读边界", () => {
  it.each(["𠮷", "文"])("正好 500,000 个 %s 仍能修改，越界事务原样拒绝", (glyph) => {
    const full = glyph.repeat(500000);
    const f = setup(full);
    expect(field().textContent.length).toBe(full.length);
    const editor = native();
    typeText("多");
    expect(f.latest().length).toBe(full.length);
    expect(screen.getByRole("alert")).toHaveTextContent("50 万个字符");
    expect(field().textContent === full).toBe(true);
    paste("添");
    all();
    shortcut("b");
    click("斜体");
    expect(f.changes).toEqual([]);
    expect(editor.isActive("bold")).toBe(false);
    act(() => {
      editor.commands.setTextSelection({ from: 1, to: 1 + glyph.length });
    });
    typeText("替");
    expect(f.latest().startsWith("替")).toBe(true);
    expect(f.changes).toHaveLength(1);
    expect(screen.queryByRole("alert")).toBeNull();
    showSource();
    expect(source()).toHaveAttribute("wrap", "off");
    expect(fireEvent.paste(source(), { clipboardData: { getData: () => "加" } })).toBe(false);
    change(full + "加");
    expect(f.changes).toHaveLength(1);
    expect(screen.getByRole("alert")).toHaveTextContent("50 万个字符");
    expect((source() as HTMLTextAreaElement).value === f.latest()).toBe(true);
  });
  it.each([500001, 1000000])("加载 %i 码点原始正文可复制且没有编辑后门", async (size) => {
    const original = "𠮷".repeat(size);
    const f = setup(original);
    try {
      const writeText = vi.fn(() => Promise.resolve());
      vi.stubGlobal("navigator", { clipboard: { writeText } });
      const region = screen.getByRole("region", { name: "只读正文" });
      expect(region.querySelector("pre")?.textContent === original).toBe(true);
      expect(screen.getByText(/50 万个字符/u)).toBeVisible();
      expect(f.container.querySelector("textarea,[contenteditable]")).toBeNull();
      fireEvent.keyDown(region, { ctrlKey: true, key: "b" });
      fireEvent.paste(region);
      await act(async () => {
        click("复制原文");
        await Promise.resolve();
      });
      expect(writeText).toHaveBeenCalledExactlyOnceWith(original);
      expect(f.changes).toHaveLength(0);
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it("未支持结构同样受限，已有内容不截断", () => {
    const src = unsupported.html + "\n" + "文".repeat(499999 - unsupported.html.length);
    const f = setup(src);
    change(src + "𠮷");
    expect((source() as HTMLTextAreaElement).value === src).toBe(true);
    expect(f.changes).toHaveLength(0);
    expect(screen.getByRole("alert")).toHaveTextContent("50 万个字符");
    f.unmount();
    const locked = setup(src + "𠮷");
    expect(locked.container.querySelector("pre")?.textContent === src + "𠮷").toBe(true);
    expect(locked.container.querySelector("textarea,[contenteditable]")).toBeNull();
  });
});

describe("#207 换稿和销毁", () => {
  it("源码移除嵌套后，短暂只读不能代替作者切回富文本", () => {
    const f = setup(unsupported.nestedStrong);
    change("**甲乙丙**");
    f.lock(true);
    expect(f.container.querySelector("textarea,[contenteditable]")).toBeNull();
    f.lock(false);
    expect(source()).toHaveValue("**甲乙丙**");
    showRich();
    expect(field().querySelector("strong")).toHaveTextContent("甲乙丙");
    expect(f.changes).toEqual(["**甲乙丙**"]);
  });
  it("主动只读再恢复编辑时继续显示最新输入", () => {
    const f = setup("雨");
    typeText("夜");
    const editor = native();
    f.lock(true);
    expect(editor.isDestroyed).toBe(true);
    expect(f.container.querySelector("pre")?.textContent).toBe("夜雨");
    f.lock(false);
    expect(field().textContent).toBe("夜雨");
    expect(f.changes).toEqual(["夜雨"]);
  });
  it("源码先修改再撤销，重进富文本时须使用最近一次富文本内容", () => {
    const f = setup("雨");
    typeText("夜");
    showSource();
    change("写错了");
    change("夜雨");
    showRich();
    expect(field().textContent).toBe(f.latest());
  });
  it("换稿销毁并解绑上一个选区、命令和回调，卸载后无残留", () => {
    const changeA = vi.fn(),
      changeB = vi.fn();
    const view = render(createElement(MarkdownEditor, { value: "甲", onChange: changeA }));
    const old = native(),
      el = field();
    view.rerender(createElement(MarkdownEditor, { value: "乙", onChange: changeB, error: "暂时不能同步" }));
    expect(old.isDestroyed).toBe(true);
    expect(el.isConnected).toBe(false);
    expect(Reflect.has(el, "editor")).toBe(false);
    expect(screen.getByRole("alert")).toHaveTextContent("暂时不能同步");
    expect(field().textContent).toBe("乙");
    expect(button("撤销")).toBeDisabled();
    fireEvent.keyDown(el, { key: "b", ctrlKey: true });
    const active = native();
    const activeView = active.view;
    view.unmount();
    expect(active.isDestroyed).toBe(true);
    expect(activeView.isDestroyed).toBe(true);
    expect(view.container.childNodes.length).toBe(0);
    expect(changeA).not.toHaveBeenCalled();
    expect(changeB).not.toHaveBeenCalled();
  });
  it("父级未接受输入时撤回 UI 改动", () => {
    const onChange = vi.fn();
    render(createElement(MarkdownEditor, { value: "雨", onChange }));
    typeText("夜");
    expect(onChange).toHaveBeenCalledExactlyOnceWith("夜雨");
    expect(field().textContent).toBe("雨");
  });
});

describe("#207 二审 · 编辑后重新打开的文字与格式", () => {
  it.each([
    ["雨倾盆。灯还亮。", 3, 5, "加粗"],
    ["雨倾盆。灯还亮。", 4, 5, "斜体"],
    ["ABC.def", 3, 5, "加粗"],
    ["前*示例*后", 1, 3, "加粗"],
    ["前*示例*后", 3, 5, "加粗"],
    ["前*示例*后", 2, 4, "行内代码"],
    ["`abc`正文", 2, 4, "加粗"],
    ["甲。𠮷", 2, 3, "斜体"],
    ["a bc  de", 1, 3, "加粗"],
    ["一 二 三", 2, 3, "斜体"]
  ] as const)("局部选择 %s %i→%i %s", (input, from, to, command) => {
    const f = setup(input);
    const before = native().state.doc;
    act(() => {
      native().commands.setTextSelection({ from, to });
    });
    click(command);
    const actual = native().state.doc;
    expect(actual.textContent).toBe(before.textContent);
    expect(actual.eq(before)).toBe(false);
    expect(f.changes).toHaveLength(1);
    const result = openMarkdown(f.latest());
    if (result.kind !== "rich") throw new Error(result.reason);
    expect(result.doc.toJSON()).toEqual(actual.toJSON());
    click("撤销");
    expect(f.latest()).toBe(input);
  });
  it("普通连续输入每次撤销一个独立输入，单次粘贴仍为一个历史项", () => {
    const f = setup("");
    typeText("甲");
    typeText("𠮷");
    typeText("乙");
    shortcut("z");
    expect(f.latest()).toBe("甲𠮷");
    shortcut("z");
    expect(f.latest()).toBe("甲");
    shortcut("y");
    expect(f.latest()).toBe("甲𠮷");
    paste("一二三");
    expect(f.latest()).toBe("甲𠮷一二三");
    shortcut("z");
    expect(f.latest()).toBe("甲𠮷");
  });
  it("段首和尾部空格不可在再次打开时消失", () => {
    const f = setup("晴");
    act(() => {
      native().view.dispatch(native().state.tr.insertText(" 晴 ", 1, 2));
    });
    const next = openMarkdown(f.latest());
    expect(next.kind === "rich" && next.doc.textContent).toBe(" 晴 ");
  });
  it("回车可写下一段，软硬换行不产生多余字符", () => {
    const f = setup("一");
    const editor = native();
    act(() => {
      editor.commands.setTextSelection(2);
      editor.commands.setHardBreak();
    });
    expect(f.latest()).not.toContain("\\");
    typeText("二");
    act(() => {
      editor.commands.splitBlock();
    });
    typeText("三");
    const next = openMarkdown(f.latest());
    if (next.kind !== "rich") throw new Error(next.reason);
    expect(next.doc.childCount).toBe(2);
    expect(next.doc.firstChild?.child(1).type.name).toBe("hardBreak");
    expect(next.doc.textContent).toBe("一二三");
  });
});

describe("#207 多个事务和粘贴边界", () => {
  it("同一渲染内修改并撤销，父级最后收到原文", () => {
    const f = setup("雨");
    const editor = native();
    act(() => {
      editor.commands.insertContent("夜");
      editor.commands.undo();
    });
    expect(f.changes).toEqual(["夜雨", "雨"]);
    expect(field().textContent).toBe("雨");
  });
  it("只选中换行符不会制造文字变更", () => {
    const f = setup("甲\n乙");
    act(() => {
      native().commands.setTextSelection({ from: 2, to: 3 });
    });
    click("加粗");
    expect(f.changes).toEqual([]);
    expect(field().textContent).toBe("甲乙");
  });
  it("组合输入同一轮内的临时值不会被逐个撤销", () => {
    const f = setup("灯");
    const editor = native();
    act(() => {
      editor.view.dispatch(editor.state.tr.insertText("l", 1).setMeta("composition", 1));
      editor.view.dispatch(editor.state.tr.insertText("亮", 1, 2).setMeta("composition", 1));
    });
    expect(f.latest()).toBe("亮灯");
    shortcut("z");
    expect(f.latest()).toBe("灯");
  });
  it("不可逆的格式化必须说明原因并保留此前正文", () => {
    const f = setup("正文");
    paste("{{作者注释}}");
    expect(screen.getByRole("alert")).toHaveTextContent("本次输入未应用");
    expect(f.changes).toEqual([]);
    expect(field().textContent).toBe("正文");
  });
  it("经源码更换后没有隐藏编辑器能偷偷写回", () => {
    const f = setup("原文");
    const editor = native();
    showSource();
    act(() => {
      editor.commands.insertContent("新");
    });
    expect(f.changes).toEqual([]);
    expect(source()).toHaveValue("原文");
    showRich();
    expect(field().textContent).toBe("原文");
  });
  it("链接取消、空地址、键盘应用与失效目标不写入正文", () => {
    const f = setup("月");
    all();
    click("链接");
    fireEvent.keyDown(screen.getByLabelText("链接地址"), { key: "Enter" });
    expect(screen.getByRole("alert")).toHaveTextContent("请检查");
    fireEvent.keyDown(screen.getByLabelText("链接地址"), { key: "Escape" });
    expect(f.changes).toEqual([]);
    click("链接");
    click("取消");
    click("链接");
    click("链接");
    expect(f.changes).toEqual([]);
    click("链接");
    const input = screen.getByLabelText("链接地址");
    fireEvent.change(input, { target: { value: "https://example.org/abc" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(f.latest()).toBe("[月](https://example.org/abc)");
  });
  it("多段落和多项格式粘贴后保留文字、顺序、链接与标题", () => {
    const f = setup("");
    paste(
      "章\n第一行\n第二行",
      "<h2>章</h2><ol start='2'><li>第一行</li><li><a href='https://example.org/' title='注释'>第二行</a></li></ol>"
    );
    const doc = openMarkdown(f.latest());
    if (doc.kind !== "rich") throw new Error(doc.reason);
    expect(doc.doc.textContent).toBe("章第一行第二行");
    expect(doc.doc.child(1).attrs["start"]).toBe(2);
    expect(doc.doc.child(1).child(1).child(0).child(0).marks[0]?.attrs["title"]).toBe("注释");
  });
  it("无效源码和超长单行的输入前检查不截断选区", () => {
    const full = "字".repeat(500000);
    const f = setup(full);
    showSource();
    const ta = source() as HTMLTextAreaElement;
    ta.setSelectionRange(0, 1);
    expect(fireEvent.paste(ta, { clipboardData: { getData: () => "𠮷" } })).toBe(true);
    expect(fireEvent.paste(ta, { clipboardData: { getData: () => "𠮷字" } })).toBe(false);
    expect([ta.selectionStart, ta.selectionEnd]).toEqual([0, 1]);
    change("\u0000");
    expect(f.changes).toEqual([]);
    expect(ta.value === full).toBe(true);
  });
});

describe("#440 源码按当前编辑代次精确撤销", () => {
  it("清空、连续撤销、重做和新分支，逐字恢复原始 CRLF、尾空格及非 BMP 字符", () => {
    const raw = "门🔑后  \r\n𠮷\r\n",
      next = "门🔑后  \r\n𠮷，雨停了。\r\n";
    const f = setup(raw);
    showSource();
    expect(button("撤销")).toBeDisabled();
    change(next.replaceAll("\r\n", "\n"));
    change("");
    click("撤销");
    expect(f.latest()).toBe(next);
    fireEvent.keyDown(source(), { key: "z", metaKey: true });
    expect(f.latest()).toBe(raw);
    fireEvent.keyDown(source(), { key: "Z", ctrlKey: true, shiftKey: true });
    expect(f.latest()).toBe(next);
    click("重做");
    expect(source()).toHaveValue("");
    click("撤销");
    change("另写一稿");
    expect(button("重做")).toBeDisabled();
    fireEvent.keyDown(source(), { key: "y", ctrlKey: true });
    expect(f.latest()).toBe("另写一稿");
    expect(f.changes).toEqual([next, "", next, raw, next, "", next, "另写一稿"]);
  });
  it("输入法一轮只占一步，系统菜单撤销不再写入浏览器私有历史", () => {
    const f = setup("雪");
    showSource();
    const area = source();
    change("雪落");
    fireEvent.compositionStart(area);
    change("雪落w");
    change("雪落wu");
    fireEvent.keyDown(area, { key: "z", ctrlKey: true, isComposing: true });
    expect(f.latest()).toBe("雪落wu");
    change("雪落无");
    fireEvent.compositionEnd(area);
    const action = (inputType: string) =>
      fireEvent(area, new InputEvent("beforeinput", { inputType, cancelable: true, bubbles: true }));
    expect(action("historyUndo")).toBe(false);
    expect(f.latest()).toBe("雪落");
    expect(action("historyRedo")).toBe(false);
    expect(f.latest()).toBe("雪落无");
    click("撤销");
    fireEvent.compositionStart(area);
    change("雪落x");
    change("雪落");
    fireEvent.compositionEnd(area);
    expect(button("重做")).toBeEnabled();
    click("重做");
    expect(f.latest()).toBe("雪落无");
  });
  it("越界输入不占步骤，父级更换原稿时销毁旧栈", () => {
    const changeA = vi.fn(),
      changeB = vi.fn();
    const mount = (value: string, onChange: (v: string) => void) =>
      createElement(MarkdownEditor, { value, onChange });
    const view = render(mount("甲", changeA));
    showSource();
    const old = source();
    change("甲乙");
    view.rerender(mount("乙", changeB));
    showSource();
    fireEvent.keyDown(old, { key: "z", ctrlKey: true });
    change("甲".repeat(500001));
    expect(button("撤销")).toBeDisabled();
    expect(source()).toHaveValue("乙");
    expect(changeB).not.toHaveBeenCalled();
  });
});

it("#440 浏览器只发不可取消的历史 input 时，忽略其他稿件的值并执行当前编辑的撤销", () => {
  const f = setup("初稿");
  showSource();
  const history = (inputType: string) =>
    fireEvent.input(source(), { inputType, target: { value: "其他稿件" } });
  history("historyUndo");
  expect(f.changes).toEqual([]);
  expect(source()).toHaveValue("初稿");
  change("改写");
  history("historyUndo");
  expect(f.latest()).toBe("初稿");
  history("historyRedo");
  expect(f.latest()).toBe("改写");
  expect(f.changes).toEqual(["改写", "初稿", "改写"]);
});

it("#440 只切换查看富文本不换原稿，回源码还能撤销，富文本真实改动后不再复用旧操作", () => {
  const f = setup("本章");
  showSource();
  change("本章的夜");
  showRich();
  showSource();
  click("撤销");
  expect(f.latest()).toBe("本章");
  click("重做");
  showRich();
  typeText("又");
  expect(f.latest()).toBe("又本章的夜");
  showSource();
  expect(button("撤销")).toBeDisabled();
  expect(button("重做")).toBeDisabled();
});
