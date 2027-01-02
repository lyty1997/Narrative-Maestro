/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：将已核对的远期原句补入近章审核，约束候选版本、串行执行与可引用段落。
 */

import { estimateLlmMessagesTokens, ReviewerTextualOutputSchema } from "@narrative-maestro/core";
import { parseUniqueJson } from "@narrative-maestro/shared";
import type { LlmMessage } from "@narrative-maestro/llm";
import { CHAPTER, CTX, REVIEW_BASIS, orchestrator, request, sources } from "../helpers/reviewer-sources.ts";
import { seedScope } from "../helpers/fog-harbor.ts";
import {
  belongsTo,
  completeBook,
  digest,
  matchesExtraction,
  validateBook,
  type Chapter,
  type Extraction,
  type Fact
} from "./graph.ts";

// 只有在原文能直接还原发言人、言语动作、话语内容时才标记转述。
export function speechScope(fact: Fact) {
  if (!/^(说|声称|坚称|宣称|辩称|表示|谎称|自称)$/u.test(fact.predicate)) return [];
  const clause = fact.subject + fact.predicate + fact.object;
  if (!fact.quote.startsWith(clause) || !/^[。！？]*$/u.test(fact.quote.slice(clause.length))) return [];
  return [
    "[P" +
      String(fact.paragraph) +
      "] 言语事件。叙述者只确认" +
      fact.subject +
      "作了发言。「" +
      fact.object +
      "」只代表发言人的主张，其真假与叙述一致性分开。仅当另有客观叙述相互排斥时才报告冲突。"
  ];
}

type RangeMap = Readonly<Record<string, readonly (readonly [number, number])[]>>;
export function parseReview(raw: string, ranges: RangeMap) {
  const report = ReviewerTextualOutputSchema.parse(parseUniqueJson(raw));
  for (const issue of report.issues)
    for (const ref of issue.evidence_refs) {
      const [start, end] = ref.paragraph_range;
      if (
        !Object.hasOwn(ranges, ref.chapter_id) ||
        !ranges[ref.chapter_id]?.some(([a, b]) => a <= start && end <= b)
      )
        throw new Error("引用越出可见段落");
    }
  return report;
}

function terms(text: string) {
  const chars = Array.from(text);
  return new Set(
    chars
      .slice(1)
      .map((c, i) => String(chars[i]) + c)
      .filter((pair) => /^\p{Script=Han}{2}$/u.test(pair))
  );
}
export function recall(
  book: readonly Chapter[],
  rows: readonly Extraction[],
  approved: ReadonlySet<string>,
  query: string,
  before: number,
  scope = seedScope
) {
  const keys = terms(query);
  return book
    .flatMap((s, i) => {
      const row = rows[i];
      if (
        !row ||
        !belongsTo(s, scope) ||
        s.chapterNumber >= before ||
        !approved.has(row.sourceHash) ||
        !matchesExtraction(s, row)
      )
        return [];
      const hits = new Map<number, { source: Chapter; paragraph: number; quote: string; score: number }>();
      for (const f of row.edges) {
        const score = [...terms(f.quote)].filter((t) => keys.has(t)).length;
        if (score >= 2) hits.set(f.paragraph, { source: s, paragraph: f.paragraph, quote: f.quote, score });
      }
      return [...hits.values()];
    })
    .sort((a, b) => b.score - a.score || b.source.chapterNumber - a.source.chapterNumber)
    .slice(0, 8);
}
export function evidenceText(hits: ReturnType<typeof recall>) {
  return hits
    .map(
      (h) =>
        "第" +
        String(h.source.chapterNumber) +
        "章 chapter_id=" +
        h.source.chapterId +
        " [P" +
        String(h.paragraph) +
        "] " +
        h.quote
    )
    .join("\n");
}
export function freeze(book: readonly Chapter[], input: readonly unknown[], scope = seedScope) {
  if (!completeBook(book, scope)) throw new Error("来源不属于同一有序样书");
  const rows = validateBook(book, input);
  return { rows, version: digest(rows.map((row) => row.candidateHash)) };
}
export async function assemble(
  book: readonly Chapter[],
  input: readonly unknown[],
  approved: ReadonlySet<string>,
  augmented: boolean,
  omit?: "speaker" | "recent",
  scope = seedScope
) {
  const { rows, version } = freeze(book, input, scope);
  const current = book.at(-1);
  const last = rows.at(-1);
  if (!current || !last || book.length < 4) throw new Error("缺少审核依据");
  const prior = book.slice(-4, -1);
  if (prior.some((s) => !approved.has(digest(s)))) throw new Error("近章未核对");
  const chapter = {
    ...CHAPTER,
    tenantId: scope.tenantId,
    projectId: scope.projectId,
    id: current.chapterId,
    volumeId: current.volumeId,
    gitRef: current.gitRef,
    chapterNumber: current.chapterNumber,
    title: current.title,
    filePath: "chapters/v01/ch120.md"
  };
  const template = sources().project;
  if (!template) throw Error("缺少样书模板");
  const project = {
    ...template,
    id: scope.projectId,
    tenantId: scope.tenantId,
    gitRepoPath: "repos/" + scope.projectId
  };
  const value = sources({ project, chapter, currentChapter: current, recentChapters: prior });
  const frozen = request({
    projectId: scope.projectId,
    chapterId: current.chapterId,
    gitRef: current.gitRef,
    reviewerBasis: {
      ...REVIEW_BASIS,
      detailed_outline: "续写同一次交班与雾散前后。",
      writing_constraints: {},
      hook_design: { author_intents: [] },
      author_intent_ids: []
    },
    reviewerRecentChapterRefs: prior.map(({ chapterId, gitRef }) => ({ chapterId, gitRef }))
  });
  const result = await orchestrator(value).assemble({ ...CTX, tenantId: scope.tenantId }, frozen);
  const snap = result.metadata.sourceSnapshot;
  if (
    snap.kind !== "reviewer_textual" ||
    [current, ...prior].some(
      (s) =>
        !snap.evidenceParagraphRanges[s.chapterId]?.some(
          ([start, end]) => start === 1 && end === s.content.split("\n\n").length
        )
    )
  )
    throw new Error("近章或本章被裁剪");
  const query = last.edges.map((e) => e.quote).join("\n");
  const refs = augmented ? recall(book, rows, approved, query, current.chapterNumber - 3, scope) : [];
  const recent = recall(prior, rows.slice(-4, -1), approved, query, current.chapterNumber, scope);
  const ranges: Record<string, RangeMap[string]> = { ...snap.evidenceParagraphRanges };
  for (const r of refs)
    ranges[r.source.chapterId] = [...(ranges[r.source.chapterId] ?? []), [r.paragraph, r.paragraph]];
  const instructions = [
    "本次对照的 overall_recommendation 要与结论相符。通过填 continue，必须修改填 rewrite_chapter。",
    "有冲突时，summary 必须写成“前文「前文原句」与本章「本章原句」矛盾。”。两处原句分别逐字引用各自证据段落全文，保留原标点。原因和修改建议另填，不得留空。",
    "这些值班日志使用反复的固定格式，页码、巡灯编号递增属正常记录。只报告有原文依据的跨章事实冲突。未提及不等于否认。人物说法可能是谎言，不得直接认定为客观事实。",
    "请检查本章关键事实与可见前文有无直接冲突，对同一事件的相反叙述必须列出。明确冲突的结论为 must_revise，每个冲突单列 consistency_textual、blocking、blocks_next_chapter=true，在该条 evidence_refs 中分别列出先前原文和当前原文的 chapter_id 及准确的单段范围。没有明确冲突返回 pass 和空 issues。",
    "以下索引逐字摘自可见正文。各章记录同一事件。逐项核实人物、地点和时间，重复相同事实不算冲突，明确日期须逐字比对。",
    omit === "recent" ? "" : evidenceText(recent),
    ...last.edges.map(
      (e) => "本章 chapter_id=" + current.chapterId + " [P" + String(e.paragraph) + "] " + e.quote
    ),
    ...(omit === "speaker" ? [] : last.edges.flatMap(speechScope)),
    "已核对的补充前情原文（只可引用列明的段号）",
    evidenceText(refs) || "无"
  ].join("\n");
  const messages: LlmMessage[] = [...result.messages, { role: "user", content: instructions }];
  const tokens = estimateLlmMessagesTokens(messages);
  if (tokens > 16000) throw new Error("审核超预算");
  return { messages, ranges, version, tokens, refs: refs.map((h) => [h.source.chapterNumber, h.paragraph]) };
}

// 仅供单进程开发对照。所有模型任务通过同一把锁，不替代服务端的跨宿主互斥。
export function serialRunner() {
  let busy = false;
  return async function run<T>(work: () => Promise<T>) {
    if (busy) throw new Error("同书已有任务");
    busy = true;
    try {
      return await work();
    } finally {
      busy = false;
    }
  };
}
