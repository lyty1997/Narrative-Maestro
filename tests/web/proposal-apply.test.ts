/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：沿用编辑锁、重读与本地副本验证候选和普通草稿分离，失败及换代不覆盖。
 */

import { it, beforeEach, afterEach, expect, vi } from "vitest";
import type { DraftPatchResponse } from "@narrative-maestro/shared";
import { DraftFixture, blocked, denied } from "../helpers/draft-sync.ts";
import { draftSamples as d } from "../helpers/draft-fixture.ts";
import { backup } from "../helpers/editor-startup.ts";

let f: DraftFixture;
beforeEach(() => {
  f = new DraftFixture();
});
afterEach(() => {
  f.close();
});
it("候选在途不抢写本机草稿，不调用普通保存，成功后同一编辑器继续写", async () => {
  const sync = await f.open(d.known);
  const original = f.raw;
  const sent = blocked<DraftPatchResponse>();
  const request = blocked<true>();
  const state = f.state;
  let commit: (() => DraftPatchResponse) | undefined;
  const result = sync.replaceSynced(state, "门🦊后", (write, _, guard) => {
    guard("sending");
    expect(write.body.adopt_current_base).toBeUndefined();
    commit = () => f.committed(write);
    request.finish(true);
    return sent.promise;
  });
  await request.promise;
  expect(f.raw).toBe(original);
  expect(f.edit.content).toBe(d.known.draft_content_temp);
  expect(sync.change("不应写入")).toBe(false);
  expect(await sync.replaceSynced(state, "第二次", f.ports.send)).toBeNull();
  expect(await sync.force(f.edit)).toBeNull();
  if (!commit) throw new Error("没有写入");
  sent.finish(commit());
  expect(await result).not.toBeNull();
  expect(f.copies.working).toMatchObject({
    content: "门🦊后",
    draft_revision: 5,
    sync_status: "synced_to_l2"
  });
  expect(f.copies.backup).toEqual(backup);
  expect(f.edit).toEqual({ content: "门🦊后", generation: 1 });
  expect(f.attempts).toHaveLength(0);
  expect(sync.change("门🦊后又开了一扇门。")).toBe(true);
  expect(await sync.force(f.edit)).not.toBeNull();
  expect(f.attempts[0]?.body.draft_revision).toBe(5);
});
it("相同文字经历手改也不能让旧对比重新生效，未同步和丢锁在发送前拦截", async () => {
  const sync = await f.open(d.empty);
  const seen = f.state;
  const send = vi.fn(f.ports.send);
  sync.change("新");
  expect(await sync.replaceSynced(f.state, "不该采纳", send)).toBeNull();
  sync.change("");
  expect(await sync.replaceSynced(seen, "不该采纳", send)).toBeNull();
  await sync.force(f.edit);
  expect(await sync.replaceSynced(seen, "过期", send)).toBeNull();
  const attempt = sync.replaceSynced(f.state, "不能写", send);
  f.authorised = false;
  expect(await attempt).toBeNull();
  expect(send).not.toHaveBeenCalled();
});
it("相同原稿下明确拒绝继续可写，更新或同文异会话均不能认领", async () => {
  const sync = await f.open(d.known);
  const original = f.raw;
  expect(
    await sync.replaceSynced(f.state, "不该采纳", () =>
      Promise.reject(denied(409, "director.proposal_stale"))
    )
  ).toBeNull();
  expect(f.state.kind).toBe("ready");
  expect(f.raw).toBe(original);
  expect(
    await sync.replaceSynced(f.state, "候选", (write) => {
      const receipt = f.committed(write);
      f.draft = { ...d.known, draft_content_temp: "候选", draft_revision: 5 };
      return Promise.resolve(receipt);
    })
  ).toBeNull();
  expect(f.state.kind).toBe("conflict");
  expect(f.raw).toBe(original);
});
it("回执断线只重读，确认前本机不写入，核实成功后不再提交", async () => {
  const sync = await f.open(d.absent);
  const original = f.raw;
  const sent = vi.fn(f.handler);
  expect(
    await sync.replaceSynced(f.state, "仅一份", async (...args) => {
      await sent(...args);
      throw new Error("断线");
    })
  ).toBeNull();
  expect(f.state.kind).toBe("unknown");
  expect(f.raw).toBe(original);
  await sync.check();
  expect(f.state.kind).toBe("ready");
  expect(f.copies.working?.content).toBe("仅一份");
  expect(f.attempts).toHaveLength(0);
  expect(sent).toHaveBeenCalledTimes(1);
});
