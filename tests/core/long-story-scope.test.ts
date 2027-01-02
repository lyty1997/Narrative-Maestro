/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：用不同归属、相同正文的完整样书交叉核对章节身份、冻结、取材和评分。
 */
import { expect, it } from "vitest";
import { fogHarbor, harbor, type HarborScope } from "../helpers/fog-harbor.ts";
import { IDS } from "../helpers/reviewer-sources.ts";
import { bind, digest, novel, type Chapter } from "../long-story/graph.ts";
import { assemble, freeze, recall } from "../long-story/review.ts";
import { scoreBook } from "../long-story/expectations.ts";

const original = {
  tenantId: IDS.tenant,
  projectId: IDS.project,
  volumeId: "00000000-0000-7000-8002-000000000001"
};
const other = { ...original, projectId: "00000000-0000-7000-8000-000000000113" };
const scopes = [
  original,
  other,
  { ...other, volumeId: IDS.volume },
  { ...other, tenantId: "00000000-0000-7000-8000-000000000112" }
];
function sample(scope: HarborScope) {
  const book = fogHarbor(scope.projectId, scope.volumeId, scope.tenantId);
  const rows = book.map((s: Chapter) => {
    const facts =
      s.chapterNumber === 4
        ? [
            {
              paragraph: 13,
              quote: harbor.secret,
              subject: "潮汐总表",
              predicate: "藏在",
              object: "三号浮标"
            }
          ]
        : [];
    const { sourceHash, candidateHash, data } = bind(s, {
      chapter: s.chapterNumber,
      facts,
      empty_reason: facts.length ? "" : "例行"
    });
    return { sourceHash, candidateHash, data };
  });
  return { scope, book, rows, approved: new Set(book.slice(0, -1).map(digest)) };
}
it("四组同名样书按租户作品卷独立重建，首稿摘要兼容", () => {
  const books = scopes.map((s) => sample(s).book);
  expect(books[0]).toEqual(novel());
  expect(digest(novel())).toBe("57d2e75c7f27489e73f03bce9b64c82153116856e3c0bff3353058ceb428470c");
  expect(new Set(books.flat().map((c) => c.chapterId)).size).toBe(480);
  expect(scopes.toReversed().map((s) => sample(s).book)).toEqual(books.toReversed());
});
it("各书独立召回与冻结，跨书批准和旧版候选无效", async () => {
  const all = scopes.map(sample);
  const versions = new Set();
  for (const { book, rows, approved, scope } of all) {
    const current = freeze(book, rows, scope);
    expect(() => freeze(book.slice(0, -1), rows.slice(0, -1), scope)).toThrow();
    await expect(
      assemble(book.slice(0, -1), rows.slice(0, -1), approved, true, undefined, scope)
    ).rejects.toThrow();
    versions.add(current.version);
    const query = (grant: Set<string>) => recall(book, current.rows, grant, harbor.secret, 117, scope);
    expect(query(approved).map((h) => h.source.chapterId)).toEqual([book[3]?.chapterId]);
    const input = await assemble(book, rows, approved, true, undefined, scope);
    expect(input.version).toBe(current.version);
    expect(Object.keys(input.ranges).sort()).toEqual(
      book
        .slice(-4)
        .map((c) => c.chapterId)
        .sort()
    );
    for (const foreign of all.filter((s) => s.scope !== scope)) {
      expect(query(foreign.approved)).toEqual([]);
      expect(() => freeze(book, rows, foreign.scope)).toThrow();
      expect(() => freeze(book, foreign.rows, scope)).toThrow();
      await expect(assemble(book, rows, foreign.approved, true, undefined, scope)).rejects.toThrow(
        "近章未核对"
      );
    }
  }
  expect(versions.size).toBe(4);
});
it("第二本书换稿只引用自己的远期原文，旧批准不能覆盖换稿", async () => {
  const { book, rows, approved, scope } = sample(other);
  const current = book[119],
    fourth = book[3],
    sibling = novel()[3];
  if (!current || !fourth || !sibling) throw Error("fixture");
  const before = freeze(book, rows, scope);
  const quote = harbor.secret.replace("三号", "九号");
  current.content = current.content.replace(harbor.contradiction, quote);
  current.gitRef = "b".repeat(40);
  expect(() => freeze(book, rows, scope)).toThrow("依据已改变");
  const { sourceHash, candidateHash, data } = bind(current, {
    chapter: 120,
    facts: [{ paragraph: 13, quote, subject: "潮汐总表", predicate: "藏在", object: "九号浮标" }],
    empty_reason: ""
  });
  rows[119] = { sourceHash, candidateHash, data };
  const input = await assemble(book, rows, approved, true, undefined, scope);
  expect(input.version).not.toBe(before.version);
  expect(input.ranges[fourth.chapterId]).toEqual([[13, 13]]);
  expect(input.ranges[sibling.chapterId]).toBeUndefined();
  fourth.gitRef = "a".repeat(40);
  const update = bind(fourth, rows[3]?.data);
  rows[3] = { sourceHash: update.sourceHash, candidateHash: update.candidateHash, data: update.data };
  expect((await assemble(book, rows, approved, true, undefined, scope)).refs).toEqual([]);
  approved.add(update.sourceHash);
  expect((await assemble(book, rows, approved, true, undefined, scope)).refs).toEqual([[4, 13]]);
});
it("评分只投影核实过的样书身份，正文稿次与实物编号不可替换", () => {
  const { book, rows, scope } = sample(other);
  const { rows: bound } = freeze(book, rows, scope);
  expect(scoreBook(book, bound, scope)).toMatchObject({ hits: [4], missed: [117, 118, 119, 120] });
  expect(() => scoreBook(book, bound, original)).toThrow();
  const fourth = book[3];
  if (!fourth) throw Error("fixture");
  for (const patch of [
    { chapterId: novel()[3]?.chapterId ?? "" },
    { gitRef: "a".repeat(40) },
    { content: fourth.content + "。" }
  ]) {
    const changed = book.with(3, { ...fourth, ...patch });
    const rebound = changed.map((c, i) => bind(c, rows[i]?.data));
    expect(() => scoreBook(changed, rebound, scope)).toThrow();
  }
});
it("绑定后置换候选或引文不能借当前批准再进入取材和评分", () => {
  const { book, rows, scope, approved } = sample(other);
  const bound = freeze(book, rows, scope).rows;
  const row = bound[3];
  if (!row) throw Error("fixture");
  const altered = structuredClone(row);
  altered.edges = [];
  expect(() => scoreBook(book, bound.with(3, altered), scope)).toThrow();
  const stale = { ...row, candidateHash: "0".repeat(64) };
  expect(recall(book, bound.with(3, stale), approved, harbor.secret, 117, scope)).toEqual([]);
});
