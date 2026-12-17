/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：固定原件提交时间，分别通过网页和租户仓储核实阶段点和引用。
 */

import { expect } from "vitest";
import { materialBook, listing, type Kind } from "./material-book.ts";
import { openAuthorFixture, type AuthorFixture } from "./author-fixture.ts";
export const day = 86400000;
const start = Date.parse("2002-02-03T15:59:59.999Z");
export function retentionClock() {
  let now = start;
  const open = () => openAuthorFixture(() => new Date(now));
  return {
    open,
    move: (offset: number) => {
      now = start + offset;
    }
  };
}
export async function historyBook(f: AuthorFixture, kind: Kind) {
  const book = await materialBook(f);
  return historyTarget(f, kind, book);
}
export function historyTarget(f: AuthorFixture, kind: Kind, book: Awaited<ReturnType<typeof materialBook>>) {
  const { w, ids, path } = book;
  const target = { kind, projectId: w.project, materialId: ids[kind] };
  const list = async () => listing((await f.request(w, path(kind))).body).data;
  const end = async () => {
    const row = (await list()).find((p) => p.operation === "day_end");
    if (!row?.snapshot_id) throw new Error("本次同步缺少收尾稿");
    return { id: row.id, snapshotId: row.snapshot_id };
  };
  const detail = (id: string) => f.request(w, path(kind) + "/" + id);
  const edit = async (revision: number, content: string) => {
    expect((await book.write(kind, revision, content)).status).toBe(200);
    return end();
  };
  const read = (id: string) => f.tx(w, (tx) => tx.materials.readSnapshot(target, id));
  const sweep = () => f.tx(w, (tx) => tx.materials.pruneHistory(target));
  return { ...book, target, list, end, detail, edit, read, sweep };
}
