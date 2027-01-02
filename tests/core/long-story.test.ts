/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：长篇对照的离线反例，覆盖改稿、错引、跨作品、空抽取、同书互斥与取材消融。
 */

import { describe, it, expect } from "vitest";
import { harbor } from "../helpers/fog-harbor.ts";
import { batch, bind, digest, novel, type Chapter } from "../long-story/graph.ts";
import { assemble, freeze, parseReview, serialRunner, speechScope } from "../long-story/review.ts";

function row(s: Chapter, quote?: string) {
  const data = {
    chapter: s.chapterNumber,
    empty_reason: quote ? "" : "无新增",
    facts: quote ? [{ paragraph: 13, quote, subject: "潮汐总表", predicate: "藏在", object: "浮标" }] : []
  };
  const { sourceHash, candidateHash } = bind(s, data);
  return { sourceHash, candidateHash, data };
}
function fixture() {
  const book = novel();
  const current = book.at(-1);
  const prior = book[3];
  if (!current || !prior) throw new Error("fixture");
  const changed = harbor.secret.replace("三号", "九号");
  current.content = current.content.replace(harbor.contradiction, changed);
  const rows = book.map((s) => row(s, s === prior ? harbor.secret : s === current ? changed : undefined));
  const approved = new Set(book.slice(0, -1).map(digest));
  return { book, rows, current, prior, approved };
}
describe("120 章候选依据", () => {
  it("只在引文直接支持的范围标明发言人，不把相邻叙述也归为人物发言", () => {
    const fact = {
      paragraph: 13,
      quote: "林音声称她没见过船。",
      subject: "林音",
      predicate: "声称",
      object: "她没见过船"
    };
    expect(speechScope(fact)).toHaveLength(1);
    expect(speechScope({ ...fact, predicate: "说" })).toEqual([]);
    expect(speechScope({ ...fact, quote: fact.quote + "船却在港内。" })).toEqual([]);
    expect(speechScope({ ...fact, quote: "林音没见过船。" })).toEqual([]);
  });
  it("冻结稿次和审批范围，固定正文后仅远期补充输入会出现第四章", async () => {
    const { book, rows, prior, approved } = fixture();
    const ablated = await assemble(book, rows, approved, false);
    const augmented = await assemble(book, rows, approved, true);
    expect(ablated.version).toBe(augmented.version);
    expect(JSON.stringify(ablated.messages)).not.toContain(harbor.secret);
    expect(JSON.stringify(augmented.messages)).toContain(harbor.secret);
    expect(augmented.refs).toEqual([[4, 13]]);
    expect(augmented.ranges[prior.chapterId]).toEqual([[13, 13]]);
    approved.delete(digest(prior));
    expect((await assemble(book, rows, approved, true)).refs).toEqual([]);
    approved.clear();
    await expect(assemble(book, rows, approved, true)).rejects.toThrow("近章未核对");
  });
  it("逐字核验引文，拒绝章序错位、少章、静默空白和不存在的关系端点", () => {
    const { book, rows, prior } = fixture();
    const facts = rows[3]?.data.facts;
    const fact = facts?.[0];
    if (!fact) throw new Error("fixture");
    const raw = { chapter: 4, empty_reason: "", facts };
    for (const change of [{ quote: "据说" + fact.quote }, { paragraph: 12 }, { object: "石碑" }])
      expect(() => bind(prior, { ...raw, facts: [{ ...fact, ...change }] })).toThrow();
    expect(() => bind(prior, { ...raw, facts: [] })).toThrow();
    expect(() => batch([prior, prior], JSON.stringify({ chapters: [raw] }))).toThrow();
    expect(() => freeze(book, rows.slice(1))).toThrow();
    expect(() => freeze(book, rows.toReversed())).toThrow();
    const src = { ...prior, content: "🌊" + prior.content };
    const edge = bind(src, raw).edges[0];
    if (!edge) throw new Error("anchor");
    expect(Array.from(src.content).slice(edge.start, edge.end).join("")).toBe(fact.quote);
  });
  it("变更旧章版本或候选后旧指纹无效，其他作品即使重新计算指纹也被拒绝", () => {
    const { book, rows, prior } = fixture();
    const initial = freeze(book, rows);
    const cached = rows[3];
    const fact = cached?.data.facts[0];
    if (!cached || !fact) throw new Error("fixture");
    fact.predicate = "位置";
    expect(() => freeze(book, rows)).toThrow("依据已改变");
    rows[3] = { ...cached, candidateHash: bind(prior, cached.data).candidateHash };
    expect(freeze(book, rows).version).not.toEqual(initial.version);
    prior.gitRef = "d".repeat(40);
    expect(() => freeze(book, rows)).toThrow("依据已改变");
    prior.projectId = prior.volumeId;
    rows[3] = row(prior, harbor.secret);
    expect(() => freeze(book, rows)).toThrow("同一有序样书");
  });
  it("禁止把未提供的段落当成原句证据", () => {
    const { prior } = fixture();
    const issue = {
      dimension: "consistency_textual",
      severity: "blocking",
      summary: "矛盾",
      evidence_refs: [{ kind: "chapter_paragraph", chapter_id: prior.chapterId, paragraph_range: [12, 13] }],
      reasoning_summary: "不同",
      suggestion: "查证",
      blocks_next_chapter: true
    };
    const content = JSON.stringify({
      conclusion: "must_revise",
      overall_recommendation: "rewrite_chapter",
      issues: [issue]
    });
    expect(() => parseReview(content, { [prior.chapterId]: [[13, 13]] })).toThrow("引用越出");
    expect(parseReview(content, { [prior.chapterId]: [[12, 13]] }).issues).toHaveLength(1);
    const inconsistent = JSON.stringify({
      conclusion: "must_revise",
      overall_recommendation: "local_revise",
      issues: [{ ...issue, blocks_next_chapter: false }]
    });
    expect(() => parseReview(inconsistent, { [prior.chapterId]: [[12, 13]] })).toThrow(
      "blocking issue 必须显式阻塞下一章"
    );
  });
  it("不允许审核与其他任务重叠，失败后可继续", async () => {
    const run = serialRunner();
    let stop!: (e: Error) => void;
    const busy = run(
      () =>
        new Promise<void>((_, reject) => {
          stop = reject;
        })
    );
    await expect(run(() => Promise.resolve())).rejects.toThrow("已有任务");
    stop(new Error("中止"));
    await expect(busy).rejects.toThrow("中止");
    await expect(run(() => Promise.resolve(true))).resolves.toBe(true);
  });
});
