/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：逐项核对作者 Markdown 的语义、原文、稳定性和共享草稿长度边界。
 */

import { describe, it, expect, vi } from "vitest";
import { DraftPatchRequestSchema } from "@narrative-maestro/shared";
import { supported, unsupported } from "../helpers/markdown-samples.ts";
import { checkDraftText } from "../../apps/web/src/features/editor/draft-text.ts";
import { openMarkdown } from "../../apps/web/src/features/editor/markdown.ts";
import { authorMarkdown } from "../../apps/web/src/features/editor/markdown-format.ts";

function rich(input: string) {
  const parsed = openMarkdown(input);
  if (parsed.kind !== "rich") throw new Error(parsed.reason);
  expect(parsed.source).toBe(input);
  return parsed.doc;
}

describe("#207 支持的 Markdown 与组合使用", () => {
  it.each(Object.entries(supported))("两次往返保持原文语义和规范形式 %s", (_name, input) => {
    const doc = rich(input);
    const markdown = authorMarkdown.serialize(doc);
    const copy = rich(markdown);
    expect(doc.eq(copy)).toBe(true);
    expect(authorMarkdown.serialize(copy)).toBe(markdown);
  });
  it("保留软、硬换行及原始列表起点", () => {
    expect(authorMarkdown.serialize(rich(supported.soft))).toBe("山\n水");
    expect(authorMarkdown.serialize(rich(supported.hard))).toBe("第一行\\\n第二行\\\n第三行");
    expect(rich(supported.ordered).firstChild?.attrs["start"]).toBe(3);
    expect(rich(supported.titles).child(3).attrs["level"]).toBe(4);
    expect(rich(supported.hr).firstChild?.type.name).toBe("horizontalRule");
    expect(rich(supported.mixed).firstChild?.lastChild?.lastChild?.type.name).toBe("horizontalRule");
    expect(rich(supported.quote).firstChild?.type.name).toBe("blockquote");
    expect(rich(supported.crlf).firstChild?.type.name).toBe("bulletList");
    expect(rich("").textContent).toBe("");
  });
  it("标记与链接标题、代码空白及内部围栏完整保留", () => {
    const link = rich(supported.link).firstChild?.firstChild?.marks[0];
    expect(link?.type.name).toBe("link");
    expect(link?.attrs).toMatchObject({ title: "引文", href: "https://example.org/%E9%9B%A8?q=(a)&k=b" });
    expect(rich(supported.em).firstChild?.firstChild?.marks.map((m) => m.type.name)).toEqual([
      "bold",
      "italic"
    ]);
    expect(rich(supported.longFence).textContent).toBe("```\n含三个反引号");
    expect(rich(supported.code).firstChild?.attrs["language"]).toBe("ts");
    expect(rich(supported.code).textContent).toBe("const n = `1`;\n");
    expect(rich(supported.literal).textContent).toBe("a`b 和  内部 ");
    expect(rich(supported.all).toString()).toContain("link(code(");
    expect(rich(supported.all).toString()).toContain("bold(code(");
    expect(rich(supported.unicode).textContent).toBe("𠮷 🙂 e\u0301中文");
  });
});
describe("#207 识别超出支持范围的原文", () => {
  it.each(Object.entries(unsupported))("处理 %s 前阻断转换", (_name, input) => {
    const spy = vi.spyOn(authorMarkdown, "serialize");
    try {
      const result = openMarkdown(input);
      expect(result).toMatchObject({ kind: "source", source: input });
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });
});
describe("#207 D7 草稿共享校验", () => {
  it.each([
    ["文", 500000],
    ["𠮷", 500000],
    ["e\u0301", 250000]
  ] as const)("只接受共享写入范围内的 %s", (text, n) => {
    const content = text.repeat(n);
    expect(checkDraftText(content)).toBeNull();
    expect(openMarkdown(content).kind).toBe("rich");
    for (const extra of ["𠮷", content]) {
      const original = content + extra;
      expect(DraftPatchRequestSchema.shape.draft_content_temp.safeParse(original).success).toBe(false);
      expect(checkDraftText(original)).toMatch(/500,000/u);
      expect(openMarkdown(original)).toMatchObject({ kind: "read-only", source: original });
    }
  });
  it.each(["含\0字符", "\ud800", "\udfff"])("无效正文不交给 Markdown 分词", (input) => {
    expect(openMarkdown(input)).toMatchObject({ kind: "read-only", source: input });
  });
});
