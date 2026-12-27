/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在普通改写已持有材料锁后发起同版清空，核实原件引用和版本比较不会倒序等待。
 */

import { beforeAll, expect, it, vi } from "vitest";
import * as recorder from "../../packages/core/src/repositories/pg/material-stage.ts";
import { PgOutlineRepository } from "../../packages/core/src/repositories/pg/outline-repository.ts";
import { PgRuleRepository } from "../../packages/core/src/repositories/pg/rule-repository.ts";
import { openAuthorFixture, type AuthorFixture } from "./author-fixture.ts";
import { materialBook, listing } from "./material-book.ts";

let f: AuthorFixture;
beforeAll(async () => {
  f = await openAuthorFixture(() => new Date("2026-05-20T11:35:00Z"));
  return f.close;
});

function intercept(kind: "outline" | "chapter_plan", ready: () => void) {
  if (kind === "outline")
    return vi.spyOn(PgOutlineRepository.prototype, "updateOutline").mockImplementationOnce(function (
      this: PgOutlineRepository,
      cmd
    ) {
      ready();
      return this.updateOutline(cmd);
    });
  return vi.spyOn(PgRuleRepository.prototype, "updateRule").mockImplementationOnce(function (
    this: PgRuleRepository,
    cmd
  ) {
    ready();
    return this.updateRule(cmd);
  });
}

it.each(["outline", "chapter_plan"] as const)(
  "%s 正常改稿已锁定时另一窗清空，后者返回版本冲突，无残留",
  async (kind) => {
    const x = await materialBook(f);
    expect((await x.write(kind, 1, "起笔")).status).toBe(200);
    const record = recorder.recordStage;
    let clearing: ReturnType<typeof x.write> | undefined;
    const block = vi.spyOn(recorder, "recordStage").mockImplementationOnce(async (...args) => {
      let unlock!: () => void;
      const arrived = new Promise<void>((resolve) => {
        unlock = resolve;
      });
      const attempt = intercept(kind, unlock);
      try {
        clearing = x.write(kind, 2, "");
        await Promise.race([
          arrived,
          clearing.then(() => {
            throw new Error("清空未到达写入点");
          })
        ]);
        await record(...args);
      } finally {
        attempt.mockRestore();
      }
    });
    try {
      const win = await x.write(kind, 2, "新内容");
      const lose = await clearing;
      expect([win.status, lose?.status]).toEqual([200, 409]);
      expect(lose?.body).toMatchObject({
        error_code: kind === "outline" ? "outline.revision_conflict" : "rule.revision_conflict",
        current: { revision: 3 }
      });
      const rows = listing((await x.get(kind)).body).data;
      expect(rows.map((row) => row.operation)).toEqual(["day_end", "day_start"]);
      const end = rows[0];
      if (!end) throw new Error("缺少最近保存");
      expect(await x.get(kind, "/" + end.id)).toMatchObject({
        body: { data: { original: { [kind === "outline" ? "body" : "detailed_outline"]: "新内容" } } }
      });
    } finally {
      block.mockRestore();
    }
  }
);
