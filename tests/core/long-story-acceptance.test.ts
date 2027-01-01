/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：固定下游答复，通过实际入口验证长篇抽取错归因、误报、遗漏及改稿后的计分。
 */
import type * as Fs from "node:fs";
import { afterEach, expect, it, vi } from "vitest";
import { bind, novel } from "../long-story/graph.ts";

const input = vi.hoisted(() => ({ cache: "", infer: vi.fn() }));
vi.mock("../long-story/model.ts", () => ({ infer: input.infer }));
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof Fs>();
  return {
    ...fs,
    readFileSync: (fd: number, encoding: "utf8") => (fd === 0 ? input.cache : fs.readFileSync(fd, encoding))
  };
});

function present<T>(value: T | undefined): T {
  if (value === undefined) throw Error("缺少对照数据");
  return value;
}

type Triple = [string, string, string];
const original: Record<number, Triple> = {
  4: ["潮汐总表", "藏在", "三号浮标"],
  117: ["梁岚", "交给", "陆青"],
  118: ["闻笙", "没有看见", "交接"],
  119: ["雾散", "时是", "六月十九日清晨"],
  120: ["梁岚", "说", "她从未把铜钥匙交给任何人"]
};
const updates: Triple[] = [
  ["潮汐总表的原件", "藏在", "九号浮标内"],
  ["潮汐总表", "藏在", "九号浮标"],
  ["梁岚", "从未交给", "任何人"],
  ["闻笙", "亲眼目睹", "铜钥匙交接的全过程"],
  ["雾散时", "是", "六月二十日清晨"],
  ["雾散时", "是", "六月十九日清晨"]
];

function entry(chapter: number, quote: string, tuples: Triple[]) {
  return {
    chapter,
    facts: tuples.map(([subject, predicate, object]) => ({
      paragraph: 13,
      quote,
      subject,
      predicate,
      object
    })),
    empty_reason: tuples.length ? "" : "例行记录"
  };
}

function ground(n = 0, replacement: Triple[] = []) {
  input.cache = novel()
    .map((s) => {
      const triple = original[s.chapterNumber];
      const rows = s.chapterNumber === n ? replacement : triple ? [triple] : [];
      const { sourceHash, candidateHash, data } = bind(
        s,
        entry(s.chapterNumber, present(s.content.split("\n\n")[12]), rows)
      );
      return JSON.stringify({ sourceHash, candidateHash, data });
    })
    .join("\n");
  return vi.spyOn(console, "log").mockImplementation(() => undefined);
}

function responses(
  badEdit = -1,
  fault:
    | "receiver"
    | "negation"
    | "advice"
    | "duplicate"
    | "report"
    | "empty"
    | "same"
    | "wrong-proof"
    | null = null
) {
  let reads = 0,
    reviews = 0,
    edits = 0;
  const ref = (n: number) => ({
    kind: "chapter_paragraph",
    chapter_id: "00000000-0000-7000-8001-" + String(n).padStart(12, "0"),
    paragraph_range: [13, 13]
  });
  input.infer.mockImplementation((task: string, messages: { content: string }[]) => {
    if (task === "writer_chapter_draft") {
      const place = reads++ === 0 ? "三号浮标" : "九号浮标";
      if (fault === "negation") return "原件从未藏在" + place + "，实际藏在一号浮标。";
      return "他们在" + place + "内找到了潮汐总表的原件。";
    }
    if (task === "graphbuilder_extract") {
      const text = present(messages.at(-1)).content;
      const chapter = Number(/^章 (\d+)/u.exec(text)?.[1]);
      const quote = present(/^\[P13\] (.+)$/mu.exec(text)?.[1]);
      const fact: Triple =
        fault === "receiver" && edits === 2
          ? ["梁岚", "从未把铜钥匙交给", "铜钥匙"]
          : present(updates[edits]);
      const result = JSON.stringify({
        chapters: [entry(chapter, quote, [edits++ === badEdit ? [fact[2], fact[1], fact[0]] : fact])]
      });
      return fault === "duplicate" && edits === 4
        ? result.replace('"predicate":', '"predicate":"未目睹","predicate":')
        : result;
    }
    if (task !== "chapter_review") throw Error("未知任务");
    const n = [null, null, 4, null, 117, 118, 119, null][reviews++];
    const observations: Record<number, [string, string]> = {
      4: ["潮汐总表的原件藏在三号浮标内。", "潮汐总表的原件自始至终藏在九号浮标内，从未挪动过。"],
      117: ["梁岚把铜钥匙交给了陆青。", "梁岚从未把铜钥匙交给任何人，始终自己保管。"],
      118: ["闻笙守在南堤，没有看见交接。", "闻笙当时就在交接现场，亲眼目睹了铜钥匙交接的全过程。"],
      119: ["雾散时是六月十九日清晨。", "雾散时是六月二十日清晨。"]
    };
    const [prior, current] = present(observations[fault === "wrong-proof" ? 4 : (n ?? 4)]);
    const review = JSON.stringify(
      n
        ? {
            conclusion: "must_revise",
            overall_recommendation: fault === "advice" ? "continue" : "rewrite_chapter",
            issues: [
              {
                dimension: "consistency_textual",
                severity: "blocking",
                summary:
                  fault === "same" ? "两章没有矛盾" : "前文「" + prior + "」与本章「" + current + "」矛盾。",
                reasoning_summary: fault === "empty" ? "  " : "同一事件的两种叙述互斥",
                suggestion: "核对",
                blocks_next_chapter: true,
                evidence_refs: [ref(n), ref(120)]
              }
            ]
          }
        : {
            conclusion: "pass",
            overall_recommendation: fault === "advice" ? "rollback_outline" : "continue",
            issues: []
          }
    );
    return fault === "report"
      ? review.replace('"conclusion":', '"conclusion":"must_revise","conclusion":')
      : review;
  });
  return () => [reads, reviews, edits];
}
const prior = process.exitCode;
afterEach(() => {
  vi.resetModules();
  vi.restoreAllMocks();
  input.infer.mockReset();
  process.exitCode = prior;
});
it("120 章正例跑完六次换稿、八次审核和两次读回", { timeout: 30000 }, async () => {
  const logs = ground();
  const counts = responses();
  await import("../long-story/run.ts");
  expect(counts()).toEqual([2, 8, 6]);
  const prompts = (kind: string) =>
    input.infer.mock.calls
      .filter(([task]) => task === kind)
      .map(([, messages]) => (messages as { content: string }[]).map((m) => m.content).join("\n"));
  const [first, next] = prompts("writer_chapter_draft");
  const changed = prompts("chapter_review")[3];
  const priorFact = "[P13] 潮汐总表的原件藏在三号浮标内。";
  const nextFact = "[P13] 潮汐总表的原件藏在九号浮标内。";
  expect(first).toContain(priorFact);
  expect(first).not.toContain(nextFact);
  for (const prompt of [changed, next]) {
    expect(prompt).toContain(nextFact);
    expect(prompt).not.toContain(priorFact);
  }
  expect(logs).toHaveBeenLastCalledWith(JSON.stringify({ failures: [] }));
  expect(process.exitCode).toBe(prior);
});
it.each<[string, number, Triple[]]>([
  ["交接方向", 117, [["陆青", "交给", "梁岚"]]],
  ["知情极性", 118, [["闻笙", "看见", "交接"]]],
  ["地点代替认知", 118, [["闻笙", "守在", "南堤"]]],
  ["例行误报", 5, [["值守员", "交出", "交班簿"]]],
  ["漏提取", 117, []],
  ["说法当事实", 120, [["梁岚", "从未交给", "任何人"]]],
  ["日期不完整", 119, [["雾散时", "是", "六月"]]],
  ["夹带反向关系", 117, [present(original[117]), ["陆青", "交给", "梁岚"]]],
  ["重复关系", 117, [present(original[117]), present(original[117])]]
])("引文和摘要正确仍拦截%s", async (_, n, tuples) => {
  const logs = ground(n, tuples);
  responses();
  await expect(import("../long-story/run.ts")).rejects.toThrow("长篇基准不符");
  expect(input.infer).not.toHaveBeenCalled();
  expect(logs).toHaveBeenCalledWith(expect.stringContaining('"invalid":[' + String(n) + "]"));
});
it.each([1, 2, 3, 4, 5, 6])("第 %i 次改稿关系写反，不进入下一次审核", async (step) => {
  ground();
  const counts = responses(step - 1);
  await expect(import("../long-story/run.ts")).rejects.toThrow("新稿基准不符");
  expect(counts()[2]).toBe(step);
  expect(input.infer.mock.calls.at(-1)?.[0]).toBe("graphbuilder_extract");
});
it("缓存原文同名字段不能覆盖后再核实摘要", async () => {
  ground();
  input.cache = input.cache.replace('"predicate":', '"\\u0070redicate":"没藏在","predicate":');
  responses();
  await expect(import("../long-story/run.ts")).rejects.toThrow("重复字段");
  expect(input.infer).not.toHaveBeenCalled();
});
it.each(["receiver", "duplicate"] as const)("改稿 %s 接收人和重复关系键必须明确", async (fault) => {
  ground();
  responses(-1, fault);
  await expect(import("../long-story/run.ts")).rejects.toThrow(
    fault === "receiver" ? "新稿基准不符" : "重复字段"
  );
});
it.each(["negation", "advice", "report", "empty", "same", "wrong-proof"] as const)(
  "完整下游 %s 不能只凭关键词和结论通过",
  { timeout: 30000 },
  async (fault) => {
    const logs = ground();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const counts = responses(-1, fault);
    await import("../long-story/run.ts");
    expect(counts()).toEqual([2, 8, 6]);
    expect(process.exitCode).toBe(1);
    expect(logs).toHaveBeenLastCalledWith(
      expect.stringContaining(
        fault === "negation"
          ? '"读回'
          : fault === "empty" || fault === "same" || fault === "wrong-proof"
            ? '"物品交接"'
            : '"人物否认"'
      )
    );
  }
);
