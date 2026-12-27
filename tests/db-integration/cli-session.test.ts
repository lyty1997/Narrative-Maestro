/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：复核登记、预览和原网页授权后的独立委托边界。
 */

import { afterAll, beforeAll, expect, it } from "vitest";
import { z } from "zod";
import { CliPairPendingSchema } from "@narrative-maestro/shared";
import { openCliFixture, pairing, type CliFixture } from "./cli-fixture.ts";
import { entry, local, previewPath, originHeaders, grantKey } from "./cli-session-fixture.ts";

let f: CliFixture;
beforeAll(async () => {
  f = await openCliFixture();
});
afterAll(async () => {
  await f.close();
});

it("已登记的新码只在网页预览，确认前不能读稿或自动变为旧码", async () => {
  const a = await f.author(),
    p = entry();
  const began = await local(f, p.begin);
  const before = await local(f, p.frame("status"));
  const unavailable = await local(f, p.frame("context"));
  const preview = await f.web(a, previewPath, { pair_code: p.code }, undefined, originHeaders);
  const legacy = await f.web(
    a,
    a.grants,
    { pair_code: p.code, question: "旧入口", materials: [], allow: [] },
    grantKey()
  );
  const issued = await f.web(a, a.grants, p.grant, grantKey());
  const after = await local(f, p.frame("status"));
  const old = pairing(),
    other = await f.author();
  const control = await f.web(
    other,
    other.grants,
    { pair_code: old.code, question: "隔离", materials: [], allow: [] },
    grantKey()
  );
  expect([
    began.status,
    before.status,
    unavailable.status,
    preview.status,
    legacy.status,
    issued.status,
    after.status,
    control.status
  ]).toEqual([201, 200, 401, 200, 409, 201, 200, 201]);
  const pending = CliPairPendingSchema.parse((began.body as { data: unknown }).data);
  expect(pending.session_id === p.identity.session_id && pending.pair_code === p.code).toBe(true);
  expect(before.body).toMatchObject({ data: { state: "pending", pending_until: pending.pending_until } });
  expect(preview.body).toMatchObject({
    data: {
      session_id: p.identity.session_id,
      device_name: "本机",
      assistant: "codex",
      pending_until: pending.pending_until
    }
  });
  expect(after.body).toMatchObject({
    data: {
      state: "active",
      scope: "project",
      project_id: a.project,
      binding: { session_id: pending.session_id, assistant: "codex", device_name: "本机", mode: "foreground" }
    }
  });
  for (const result of [began, before, unavailable, preview, issued, after]) {
    expect(result.cache).toBe("no-store");
    expect(JSON.stringify(result.body).includes(p.identity.proof)).toBe(false);
    const ids = z.object({ request_id: z.uuid(), trace_id: z.uuid() });
    (result.status >= 400 ? ids : z.object({ meta: ids })).parse(result.body);
  }
});
