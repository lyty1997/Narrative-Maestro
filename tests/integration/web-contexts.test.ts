/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：核实匿名与登录上下文、租户归属、并发轮换和失联后的迟到结果。
 */

import { it, expect, describe, vi } from "vitest";
import { Hono } from "hono";
import { CLI_IDLE_MS, WEB_LOGIN, createUuidV7 } from "@narrative-maestro/shared";
import { authorRoute, browserBinding } from "../../apps/api/src/cli/web-adapter.ts";
import { loadAppConfig } from "../../apps/api/src/config/env.ts";
import { onError } from "../../apps/api/src/middleware/error-handler.ts";
import { requestContext } from "../../apps/api/src/middleware/request-context.ts";
import type { AppEnv } from "../../apps/api/src/types.ts";
import { openWebChannel } from "../../apps/api/src/cli/web-channel.ts";
import { WebContexts } from "../../apps/api/src/cli/web-contexts.ts";

const owner = {
  account: "one",
  tenant: "a",
  device: "desk",
  instance: "local",
  generation: "a",
  fingerprint: "key"
};
const approved = { ...owner, session: "server-only", csrf: "next" };
async function fixture() {
  const link = new AbortController();
  const channel = await openWebChannel(
    { operation_id: "01a2ab5c-f5b8-7492-9641-81882a4c052e", origin_id: "a".repeat(32), local_port: 23456 },
    link.signal,
    () => Promise.resolve(owner),
    []
  );
  const contexts = new WebContexts(channel);
  const origin = channel.origin;
  function start() {
    const anonymous = contexts.start(origin, "old");
    if (!anonymous) throw Error();
    return anonymous.reference;
  }
  return { link, contexts, origin, start };
}
describe("P06", () => {
  it("登录缺少匿名上下文时沿用统一 403 响应，业务路由不接收提交内容", async () => {
    const app = new Hono<AppEnv>();
    app.use("*", requestContext);
    app.onError(onError);
    const submitted = vi.fn();
    app.post(WEB_LOGIN, (c) => {
      browserBinding(c.req.raw);
      submitted();
      return c.json({});
    });
    const ctl = new AbortController();
    const post = authorRoute("POST", app.fetch, loadAppConfig({ NODE_ENV: "test" }).session);
    const channel = await openWebChannel(
      { operation_id: createUuidV7(), origin_id: "b".repeat(32), local_port: 12345 },
      ctl.signal,
      () => Promise.resolve(owner),
      [post]
    );
    try {
      const trace = createUuidV7();
      const headers = vi.fn();
      let response = "";
      await channel.deliver(
        channel.reply.channel_id,
        "POST",
        WEB_LOGIN,
        ctl.signal,
        (chunk) => {
          response += Buffer.from(chunk).toString();
          return Promise.resolve();
        },
        {
          trace,
          input: { channel, method: "POST", path: WEB_LOGIN, headers: {}, body: Buffer.from("{}") },
          respond: headers
        }
      );
      expect(headers).toHaveBeenCalledWith(403, { "content-type": "application/json" });
      expect(JSON.parse(response)).toMatchObject({ error_code: "auth.csrf_invalid", trace_id: trace });
      expect(submitted).not.toHaveBeenCalled();
    } finally {
      channel.close();
    }
  });
  it("keeps pre-login references read-disabled and atomically rotates once", async () => {
    const { link, contexts, origin, start } = await fixture();
    try {
      const old = start();
      const sign = vi.fn(() => Promise.resolve(approved));
      expect(contexts.read(origin, old)).toBeUndefined();
      expect(await contexts.login(origin, old, "wrong", sign)).toBeUndefined();
      expect(await contexts.login(origin + "0", old, "old", sign)).toBeUndefined();
      const results = await Promise.all([
        contexts.login(origin, old, "old", sign),
        contexts.login(origin, old, "old", sign)
      ]);
      expect(sign).toHaveBeenCalledTimes(1);
      const logged = results[0];
      if (!logged) throw Error();
      expect(logged.reference).not.toBe(old);
      expect(results[1]).toBeUndefined();
      expect(contexts.read(origin, old)).toBeUndefined();
      expect(contexts.read(origin + "0", logged.reference)).toBeUndefined();
      expect(contexts.read(origin, logged.reference + "=")).toBeUndefined();
      expect(contexts.read(origin, logged.reference + "\n")).toBeUndefined();
      expect(contexts.write(origin, logged.reference, "错误")).toBeUndefined();
      expect(contexts.write(origin, logged.reference, "old")).toBeUndefined();
      expect(contexts.logout(origin, logged.reference, "wrong")).toBe(false);
      expect(contexts.write(origin, logged.reference, "next")).toBeDefined();
    } finally {
      link.abort();
    }
  });
  it("does not share author state across channels or resurrect a logged-out browser", async () => {
    const first = await fixture(),
      second = await fixture();
    try {
      const { contexts, origin, start } = first;
      const login = () => contexts.login(origin, start(), "old", () => Promise.resolve(approved));
      const a = await login(),
        b = await login();
      if (!a || !b) throw Error();
      expect(second.contexts.read(origin, a.reference)).toBeUndefined();
      const session = contexts.read(origin, a.reference);
      expect(contexts.logout(origin, a.reference, a.csrf)).toBe(true);
      expect(session?.signal.aborted).toBe(true);
      expect(contexts.read(origin, a.reference)).toBeUndefined();
      expect(contexts.confirmedLogout(origin, a.reference, a.csrf)).toBe(true);
      expect(contexts.confirmedLogout(origin + "0", a.reference, a.csrf)).toBe(false);
      expect(contexts.confirmedLogout(origin, a.reference, "wrong")).toBe(false);
      expect(contexts.confirmedLogout(origin, b.reference, b.csrf)).toBe(false);
      expect(second.contexts.confirmedLogout(origin, a.reference, a.csrf)).toBe(false);
      expect(contexts.read(origin, b.reference)).toBeDefined();
      first.link.abort();
      expect(contexts.read(origin, b.reference)).toBeUndefined();
      expect(contexts.confirmedLogout(origin, a.reference, a.csrf)).toBe(false);
    } finally {
      first.link.abort();
      second.link.abort();
    }
  });
  it("原注销确认有界且重复核对不续期，不能挤占新登录", async () => {
    vi.useFakeTimers();
    const { contexts, origin, link, start } = await fixture();
    try {
      const close = async () => {
        const row = await contexts.login(origin, start(), "old", () => Promise.resolve(approved));
        if (!row || !contexts.logout(origin, row.reference, row.csrf)) throw Error();
        return () => contexts.confirmedLogout(origin, row.reference, row.csrf);
      };
      const first = await close();
      for (let i = 0; i < 31; i++) await close();
      expect(first()).toBe(true);
      const last = await close();
      expect(first()).toBe(false);
      for (let i = 0; i < 32; i++) start();
      vi.advanceTimersByTime(CLI_IDLE_MS - 1);
      expect(last()).toBe(true);
      vi.advanceTimersByTime(1);
      expect(last()).toBe(false);
      await close();
      link.abort();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      link.abort();
      vi.useRealTimers();
    }
  });
  it("rejects wrong owners, wrong tenants, stale CSRF and a late login", async () => {
    const { contexts, origin, start, link } = await fixture();
    try {
      for (const delta of [{ account: "another" }, { tenant: "other" }, { csrf: "old" }])
        expect(
          await contexts.login(origin, start(), "old", () => Promise.resolve({ ...approved, ...delta }))
        ).toBeUndefined();
      const pending = contexts.login(origin, start(), "old", () => Promise.resolve(approved));
      link.abort();
      expect(await pending).toBeUndefined();
      expect(contexts.start(origin, "csrf")).toBeUndefined();
    } finally {
      link.abort();
    }
  });
  it("bounds idle entries and releases timers on disconnect", async () => {
    vi.useFakeTimers();
    const { contexts, origin, link, start } = await fixture();
    try {
      for (let i = 0; i < 32; i++) start();
      expect(contexts.start(origin, "old")).toBeUndefined();
      vi.advanceTimersByTime(CLI_IDLE_MS);
      expect(start()).toBeTruthy();
    } finally {
      link.abort();
      vi.useRealTimers();
    }
  });
});
