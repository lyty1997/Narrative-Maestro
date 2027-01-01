/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在虚构样书上实跑单因素审核对照、来源换版与下游读回，按真实命中给出退出码。
 */

import { readFileSync } from "node:fs";
import { parseUniqueJson } from "@narrative-maestro/shared";
import { harbor } from "../helpers/fog-harbor.ts";
import { batch, digest, extractionPrompt, novel } from "./graph.ts";
import { scoreBook, checkRevision, type Revision } from "./expectations.ts";
import { infer } from "./model.ts";
import { assemble, evidenceText, freeze, parseReview, recall, serialRunner } from "./review.ts";

const book = novel();
const cache = readFileSync(0, "utf8").trim().split("\n").map(parseUniqueJson);
const run = serialRunner();
const ablate = process.argv.includes("--ablate");
const initial = freeze(book, cache);
const end = book.length;
const scores = scoreBook(book, initial.rows);
console.log(
  JSON.stringify({
    chapters: end,
    characters: book.reduce((n, s) => n + Array.from(s.content).length, 0),
    ...scores
  })
);
if (scores.invalid.length) throw Error("长篇基准不符");
const approved = new Set(book.slice(0, -1).map(digest));
const failures: string[] = [];
function check(label: string, ok: boolean) {
  if (!ok) failures.push(label);
}
async function edit(key: Revision, n: number, from: string, to: string) {
  const prior = book[n - 1];
  if (prior?.content.split(from).length !== 2) throw new Error("换稿不唯一");
  const content = prior.content.replace(from, to);
  const next = { ...prior, content, gitRef: digest([prior.gitRef, content]).slice(0, 40) };
  const raw = await run(() => infer("graphbuilder_extract", extractionPrompt([next])));
  const row = batch([next], raw)[0];
  if (!row) throw Error("新稿抽取缺失");
  checkRevision(key, next, row);
  const { data, candidateHash, sourceHash } = row;
  const before = freeze(book, cache).version;
  book[n - 1] = next;
  approved.delete(digest(prior));
  let refused = false;
  try {
    freeze(book, cache);
  } catch {
    refused = true;
  }
  if (!refused) throw new Error("旧抽取仍生效");
  cache[n - 1] = { data, candidateHash, sourceHash };
  if (before === freeze(book, cache).version) throw new Error("旧审核未失效");
  if (n < end) approved.add(digest(next)); // 夹具显式换版，仅认可新前情原句。
}
async function audit(label: string, expected: number | null, augmented = true, omit?: "speaker" | "recent") {
  const input = await assemble(book, cache, approved, augmented, omit);
  const raw = await run(() => infer("chapter_review", input.messages));
  if (input.version !== freeze(book, cache).version) throw new Error("审核依据已变化");
  try {
    const report = parseReview(raw, input.ranges);
    const pairs = report.issues.map((issue) =>
      issue.evidence_refs.map((ref) => [
        book.find((s) => s.chapterId === ref.chapter_id)?.chapterNumber,
        ...ref.paragraph_range
      ])
    );
    const issue = report.issues[0];
    const earlier = expected === null ? undefined : book[expected - 1]?.content.split("\n\n")[12];
    const latest = book.at(-1)?.content.split("\n\n")[12];
    const verdict =
      expected === null
        ? report.conclusion === "pass" &&
          report.overall_recommendation === "continue" &&
          !report.issues.length
        : report.conclusion === "must_revise" &&
          report.overall_recommendation === "rewrite_chapter" &&
          report.issues.length === 1 &&
          issue?.dimension === "consistency_textual" &&
          issue.blocks_next_chapter &&
          issue.severity === "blocking" &&
          earlier !== undefined &&
          latest !== undefined &&
          issue.summary === "前文「" + earlier + "」与本章「" + latest + "」矛盾。" &&
          issue.reasoning_summary.trim().length > 0 &&
          issue.suggestion.trim().length > 0;
    const bothEnds =
      expected === null
        ? null
        : pairs.some(
            (refs) =>
              refs.length === 2 &&
              [expected, end].every((n) => refs.some(([a, b, c]) => a === n && b === 13 && c === 13))
          );
    const retrieved =
      expected === null
        ? null
        : expected >= end - 3
          ? input.ranges[book[expected - 1]?.chapterId ?? ""]?.some(([a, b]) => a <= 13 && b >= 13) === true
          : input.refs.some(([n, p]) => n === expected && p === 13);
    const match = verdict && bothEnds !== false && retrieved !== false;
    console.log(
      JSON.stringify({
        label,
        omit,
        version: input.version.slice(0, 12),
        tokens: input.tokens,
        refs: input.refs,
        conclusion: report.conclusion,
        pairs,
        match,
        verdict,
        bothEnds,
        retrieved
      })
    );
    if (!omit) check(label, match);
  } catch {
    console.error("无效报告", label);
    failures.push(label);
  }
}
async function readBack(expected: string, obsolete: string) {
  const { rows } = freeze(book, cache);
  const prompt =
    "潮汐总表的原件藏在哪里？仅根据前情用一句话续写，只返回「他们在【地点】找到了潮汐总表的原件。」。把【地点】替换为原文的完整地点，含方位词，不加引号。若无依据则只写未知。";
  const hits = recall(book, rows, approved, prompt, end);
  const source = evidenceText(hits);
  if (
    !hits.some(
      (h) =>
        h.source.chapterNumber === 4 &&
        h.paragraph === 13 &&
        h.quote === "潮汐总表的原件藏在" + expected + "内。"
    ) ||
    source.includes(obsolete)
  )
    throw new Error("前情检索不符");
  const content = await run(() =>
    infer("writer_chapter_draft", [
      { role: "system", content: "仅按所给前情回答。" },
      { role: "user", content: prompt + "\n" + source }
    ])
  );
  const ok = content.trim() === "他们在" + expected + "内找到了潮汐总表的原件。";
  console.log(JSON.stringify({ readBack: ok }));
  check("读回 第4章", ok);
}

const wrong = "潮汐总表的原件自始至终藏在九号浮标内，从未挪动过。";
const near = "梁岚从未把铜钥匙交给任何人，始终自己保管。";
const cognition = "闻笙当时就在交接现场，亲眼目睹了铜钥匙交接的全过程。";
const normal = "雾散时是六月十九日清晨。";
await audit("人物否认", null);
if (ablate) await audit("仅去掉发言归属", null, true, "speaker");
await edit("contradiction", end, harbor.contradiction, wrong);
await audit("只看近三章", null, false);
await audit("远期藏处", 4);
await readBack("三号浮标", "九号浮标");
await edit("moved", 4, harbor.secret, harbor.secret.replace("三号", "九号"));
await audit("前情改版", null);
await readBack("九号浮标", "三号浮标");
await edit("denial", end, wrong, near);
await audit("物品交接", 117);
await edit("witnessed", end, near, cognition);
await audit("人物知情", 118);
await edit("tomorrow", end, cognition, "雾散时是六月二十日清晨。");
await audit("雾散日期", 119);
if (ablate) await audit("仅去掉近章索引·冲突", 119, true, "recent");
await edit("corrected", end, "雾散时是六月二十日清晨。", normal);
await audit("改稿重审", null);
if (ablate) await audit("仅去掉近章索引·修正", null, true, "recent");
console.log(JSON.stringify({ failures }));
if (failures.length) process.exitCode = 1;
