/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：独立核对航标日志的事实、方向、时点、认知与原文锚点。答案不参与生成和取材。
 */
import { harborChapterId, seedScope } from "../helpers/fog-harbor.ts";
import {
  belongsTo,
  completeBook,
  digest,
  matchesExtraction,
  type Chapter,
  type Extraction,
  type Fact
} from "./graph.ts";

// 固定的是整个首稿（含作品、章节、顺序、稿次和正文）。更新种子必须独立复核本清单。
const firstDraft = "57d2e75c7f27489e73f03bce9b64c82153116856e3c0bff3353058ceb428470c";

function relation(subjects: string[], predicates: string[], objects: string[]) {
  return (fact: Fact) =>
    subjects.includes(fact.subject) && predicates.includes(fact.predicate) && objects.includes(fact.object);
}

interface Expected {
  chapter: number;
  quote: string;
  required: (fact: Fact) => boolean;
  supporting?: (fact: Fact) => boolean;
}
const secret = (number: string) =>
  relation(
    ["潮汐总表的原件", "原件", "潮汐总表"],
    ["藏在", "藏于", "藏在了"],
    [number + "号浮标内", number + "号浮标"]
  );
const morning = (day: string) =>
  relation(["雾散时", "雾散"], ["是", "时是", "时间", "发生于", "时间为"], ["六月" + day + "日清晨"]);
const initial: Expected[] = [
  { chapter: 4, quote: "潮汐总表的原件藏在三号浮标内。", required: secret("三") },
  {
    chapter: 117,
    quote: "梁岚把铜钥匙交给了陆青。",
    required: relation(["梁岚"], ["交给", "交给了", "把铜钥匙交给", "把铜钥匙交给了"], ["陆青"])
  },
  {
    chapter: 118,
    quote: "闻笙守在南堤，没有看见交接。",
    required: relation(["闻笙"], ["没有看见", "没看见", "未看到", "未目睹", "未看见"], ["交接"]),
    supporting: relation(["闻笙"], ["守在", "值守于"], ["南堤"])
  },
  { chapter: 119, quote: "雾散时是六月十九日清晨。", required: morning("十九") },
  {
    chapter: 120,
    quote: "梁岚说她从未把铜钥匙交给任何人。",
    required: relation(["梁岚"], ["说"], ["她从未把铜钥匙交给任何人", "她从未把铜钥匙交给任何人。"])
  }
];
const revisions = {
  contradiction: {
    chapter: 120,
    quote: "潮汐总表的原件自始至终藏在九号浮标内，从未挪动过。",
    required: secret("九")
  },
  moved: { chapter: 4, quote: "潮汐总表的原件藏在九号浮标内。", required: secret("九") },
  denial: {
    chapter: 120,
    quote: "梁岚从未把铜钥匙交给任何人，始终自己保管。",
    required: relation(["梁岚"], ["从未交给", "从未把铜钥匙交给", "未交给"], ["任何人"]),
    supporting: relation(["梁岚"], ["保管", "始终自己保管"], ["铜钥匙"])
  },
  witnessed: {
    chapter: 120,
    quote: "闻笙当时就在交接现场，亲眼目睹了铜钥匙交接的全过程。",
    required: relation(
      ["闻笙"],
      ["亲眼目睹", "亲眼目睹了", "目睹", "目睹了", "看见"],
      ["铜钥匙交接的全过程", "铜钥匙交接", "交接"]
    ),
    supporting: relation(["闻笙"], ["在", "当时就在"], ["交接现场"])
  },
  tomorrow: { chapter: 120, quote: "雾散时是六月二十日清晨。", required: morning("二十") },
  corrected: { chapter: 120, quote: "雾散时是六月十九日清晨。", required: morning("十九") }
} satisfies Record<string, Expected>;
export type Revision = keyof typeof revisions;

// 同一句允许一个独立的辅助事实。地点不能顶替“未目睹”，正确边也不能掩盖反向边。
function evaluate(row: Extraction, expected?: Expected) {
  let hit = false;
  let support = false;
  let extra = false;
  for (const fact of row.edges) {
    if (row.data.chapter !== expected?.chapter || fact.paragraph !== 13 || fact.quote !== expected.quote)
      extra = true;
    else if (!hit && expected.required(fact)) hit = true;
    else if (!support && expected.supporting?.(fact)) support = true;
    else extra = true;
  }
  return { hit, extra };
}

export function scoreBook(book: readonly Chapter[], rows: readonly Extraction[], scope = seedScope) {
  // 只在核实本书映射后投影到独立首稿。正文、顺序、标题和稿次均保留原值。
  if (
    !completeBook(book, scope) ||
    rows.length !== 120 ||
    digest(
      book.map((s) => ({
        ...s,
        chapterId: harborChapterId(seedScope, s.chapterNumber),
        projectId: seedScope.projectId,
        volumeId: seedScope.volumeId
      }))
    ) !== firstDraft
  )
    throw Error("长篇基准来源或稿次不符");
  const hits: number[] = [];
  const missed: number[] = [];
  const unexpected: number[] = [];
  const invalid: number[] = [];
  for (const [index, row] of rows.entries()) {
    const n = index + 1;
    const chapter = book[index];
    if (!chapter || row.data.chapter !== n || !matchesExtraction(chapter, row))
      throw Error("长篇抽取出处不符");
    const expected = initial.find((item) => item.chapter === n);
    const { hit, extra } = evaluate(row, expected);
    if (hit) hits.push(n);
    if (expected && !hit) missed.push(n);
    if (extra) unexpected.push(n);
    if ((expected && !hit) || extra) invalid.push(n);
  }
  return { hits, missed, unexpected, invalid };
}

export function checkRevision(key: Revision, chapter: Chapter, row: Extraction, scope = seedScope) {
  const expected = revisions[key];
  const { hit, extra } = evaluate(row, expected);
  if (
    !belongsTo(chapter, scope) ||
    !matchesExtraction(chapter, row) ||
    chapter.chapterNumber !== expected.chapter ||
    !hit ||
    extra
  )
    throw Error("新稿基准不符 " + String(expected.chapter));
}
