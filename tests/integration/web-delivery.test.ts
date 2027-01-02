/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：用真实工作台双向流核对版本、末次复核、流控等待与交付名额的回收。
 */

import { EventEmitter, once } from "node:events";
import { constants, type ClientHttp2Session, type OutgoingHttpHeaders } from "node:http2";
import { expect, it } from "vitest";
import {
  WEB_AUTHORITY,
  WEB_CHANNEL,
  WEB_CSRF,
  WEB_LOGIN,
  WEB_ME,
  WEB_PROJECTS,
  WEB_WORKER,
  createUuidV7
} from "@narrative-maestro/shared";
import type { WebRoute } from "../../apps/api/src/cli/web-channel.ts";
import type { WebLink } from "../../scripts/native/web-gateway.ts";
import { loopbackFetch, withWorkbenchLink } from "../helpers/workbench-link.ts";
import { CHAPTER, writerOperation } from "../helpers/writer-fixture.ts";
import { writerBytes, writerSuccess } from "../helpers/writer-stream.ts";

const owner = {
  instance: "local",
  generation: "test",
  device: "paired",
  fingerprint: "active",
  account: "one",
  tenant: "space"
};
const generate = "/api/v1/chapters/" + CHAPTER + "/generate";
const events = writerSuccess(writerOperation()).map((frame) => writerBytes(frame));
// 用线上的字面契约作独立对照，双方一起改错常量也不能通过。
const version = "x-maestro-web-delivery";
const receipt = "x-maestro-web-complete";
const signed = { [version]: "trailers-v1" };
const accepted = [[receipt, "1"]];

function open(link: WebLink, path: string, fields: OutgoingHttpHeaders = signed) {
  const method = path === generate || path === WEB_LOGIN ? "POST" : "GET";
  const signal = AbortSignal.timeout(3500);
  const stream = link.session.request(
    {
      ":method": method,
      ":path": path,
      ":authority": WEB_AUTHORITY,
      [WEB_CHANNEL]: link.channel,
      "x-trace-id": createUuidV7(),
      ...fields
    },
    { signal }
  );
  const result = { status: 0, failed: false, bytes: 0, trailers: [] as string[][] };
  stream.on("response", (headers) => {
    result.status = headers[":status"] ?? 0;
  });
  stream.on("trailers", (_headers, flags, raw) => {
    if (!(flags & constants.NGHTTP2_FLAG_END_STREAM)) result.failed = true;
    result.trailers.push(raw);
  });
  stream.on("data", (bytes: Buffer) => {
    result.bytes += bytes.length;
  });
  stream.on("error", () => {
    result.failed = true;
  });
  const closed = new Promise<void>((resolve) => stream.once("close", resolve));
  if (method === "POST") stream.end("{}");
  return { stream, result, closed, signal };
}

function windowSize(session: ClientHttp2Session, size: number): Promise<void> {
  return new Promise((resolve, reject) => {
    session.settings({ initialWindowSize: size }, (error) => {
      if (error) reject(error);
      else resolve();
    });
  });
}

it("交付版本缺失、重复、错误或伪造回执均在写入前拒绝", async () => {
  let writes = 0;
  const login: WebRoute = {
    path: WEB_LOGIN,
    method: "POST",
    stream: false,
    async *read(_signal, exchange) {
      writes++;
      exchange?.respond(200, { "content-type": "application/json" });
      yield await Promise.resolve(Buffer.from("{}"));
    }
  };
  await withWorkbenchLink(
    [login],
    () => owner,
    async ({ link }) => {
      for (const invalid of [
        {},
        { [version]: "" },
        { [version]: "trailers-v2" },
        { [version]: "TRAILERS-V1" },
        { [version]: ["trailers-v1", "trailers-v1"] },
        { [version]: ["trailers-v1", "bad"] },
        { ...signed, [receipt]: "1" }
      ]) {
        const bad = open(link, WEB_LOGIN, invalid);
        await bad.closed;
        expect(bad.signal.aborted).toBe(false);
        expect([bad.result.status, bad.result.trailers, writes]).toEqual([0, [], 0]);
      }
      const good = open(link, WEB_LOGIN, {
        ...signed,
        "x-csrf-token": "test",
        "x-maestro-web-session": "test",
        "x-maestro-version": "3",
        "idempotency-key": createUuidV7()
      });
      await good.closed;
      expect(good.result).toEqual({ status: 200, failed: false, bytes: 2, trailers: accepted });
      expect(writes).toBe(1);
    }
  );
});

const shapes = [
  ["空体", WEB_CSRF, 200, "application/json", []],
  ["JSON", WEB_ME, 200, "application/json", [Buffer.from('{"ok":'), Buffer.from("true}")]],
  ["创建", WEB_LOGIN, 201, "application/json", [Buffer.from("{}")]],
  ["匿名", WEB_ME, 401, "application/json", [Buffer.from("{}")]],
  ["争锁", generate, 423, "application/json", [Buffer.from("{}")]],
  ["页面", WEB_PROJECTS, 200, "text/html", [Buffer.from("<p>ok</p>")]],
  ["脚本", WEB_WORKER, 200, "text/javascript", [Buffer.from("void 0")]],
  ["SSE", generate, 200, "text/event-stream", events]
] as const;

it.each(shapes)(
  "交付 %s 须在末次复核后完成，失败不能借已排队的数据正常结束",
  async (_name, path, status, media, parts) => {
    const method = path === generate || path === WEB_LOGIN ? "POST" : "GET";
    let calls = 0,
      lastChecks = 0;
    const route: WebRoute = {
      path,
      method,
      stream: path === generate,
      async *read(_signal, exchange) {
        const n = ++calls;
        let exhausted = false;
        let headersChecked = false;
        exchange?.protect?.(new AbortController().signal, () => {
          if (exhausted && headersChecked) {
            lastChecks++;
            if (n === 1) return Promise.reject(Error("复核失败"));
          }
          // 空体也要先通过首部复核，再在允许发送尾部时注入失败。
          headersChecked = true;
          return Promise.resolve();
        });
        exchange?.respond(status, { "content-type": media, "content-security-policy": "default-src 'none'" });
        for (const part of parts) yield await Promise.resolve(part);
        exhausted = true;
      }
    };
    await withWorkbenchLink(
      [route],
      () => owner,
      async ({ site }) => {
        const signal = AbortSignal.timeout(3500);
        const read = async () => {
          const res = await loopbackFetch(site)(path, {
            method,
            signal,
            credentials: "omit",
            mode: "same-origin",
            redirect: "error",
            ...(method === "POST" ? { body: "{}", headers: { "content-type": "application/json" } } : {})
          }).catch(() => null);
          if (!res) return null;
          for (const name of [version, receipt, "trailer"]) expect(res.headers.has(name)).toBe(false);
          const body = await res.text().catch(() => null);
          return body === null ? null : { status: res.status, body };
        };
        // 被拒绝时，首部尚未送达返回 502，已经开始则中断，不能误判为业务响应。
        const first = await read();
        if (parts.length === 0) expect(first).toEqual({ status: 502, body: "" });
        else expect(first === null || first.status === 502).toBe(true);
        expect([calls, lastChecks, signal.aborted]).toEqual([1, 1, false]);
        const ok = await read();
        expect(ok).toEqual({ status, body: Buffer.concat(parts).toString() });
        expect([calls, lastChecks]).toEqual([2, 2]);
      }
    );
  }
);

it.each(["恢复", "注销", "过期", "移除", "取消", "断链"])(
  "零窗口等待尾部期间%s，保留原保护并收回流",
  async (change) => {
    const lifetime = new AbortController();
    const gate = new EventEmitter();
    let current = true,
      session = true,
      checks = 0,
      reads = 0;
    const route: WebRoute = {
      path: generate,
      method: "POST",
      stream: true,
      async *read(_signal, exchange) {
        reads++;
        exchange?.protect?.(lifetime.signal, () => {
          checks++;
          return session ? Promise.resolve() : Promise.reject(Error("会话过期"));
        });
        exchange?.respond(200, { "content-type": "text/event-stream" });
        for (const bytes of events) yield await Promise.resolve(bytes);
        gate.emit("queued");
      }
    };
    await withWorkbenchLink(
      [route],
      () => (current ? owner : undefined),
      async ({ link }) => {
        await windowSize(link.session, 0);
        const queued = once(gate, "queued", { signal: AbortSignal.timeout(2500) });
        const pending = open(link, generate);
        await queued;
        // SETTINGS 往返是独立于正文窗口的屏障，不用计时猜测服务端是否已处理写入。
        await windowSize(link.session, 0);
        expect([checks, pending.result.bytes, pending.result.trailers]).toEqual([events.length, 0, []]);
        if (change === "过期") session = false;
        if (change === "移除") current = false;
        if (change === "注销") lifetime.abort();
        if (change === "取消") pending.stream.close(constants.NGHTTP2_CANCEL);
        if (change === "断链") link.session.destroy();
        if (change === "恢复" || change === "过期" || change === "移除")
          await windowSize(link.session, 65535);
        await pending.closed;
        expect([reads, pending.signal.aborted]).toEqual([1, false]);
        if (change === "恢复") {
          expect(pending.result).toEqual({
            status: 200,
            failed: false,
            bytes: Buffer.concat(events).length,
            trailers: accepted
          });
          expect(checks).toBe(events.length + 1);
        } else {
          expect(pending.result.trailers).toEqual([]);
          if (change === "注销" || change === "取消") expect(pending.result.bytes).toBe(0);
        }
      }
    );
  }
);

it("末次核验结果迟到时注销优先，不能补发回执", async () => {
  const lifetime = new AbortController();
  const gate = new EventEmitter();
  const signal = AbortSignal.timeout(2500);
  let done = false;
  const route: WebRoute = {
    method: "GET",
    path: WEB_ME,
    stream: false,
    async *read(_s, exchange) {
      exchange?.protect?.(lifetime.signal, async () => {
        if (!done) return;
        const resume = once(gate, "resume", { signal });
        gate.emit("checking");
        await resume;
      });
      exchange?.respond(200, { "content-type": "application/json" });
      yield await Promise.resolve(Buffer.from("{}"));
      done = true;
    }
  };
  await withWorkbenchLink(
    [route],
    () => owner,
    async ({ link }) => {
      const entered = once(gate, "checking", { signal });
      const pending = open(link, WEB_ME);
      await entered;
      lifetime.abort();
      gate.emit("resume");
      await pending.closed;
      expect([signal.aborted, pending.signal.aborted, pending.result.trailers]).toEqual([false, false, []]);
    }
  );
});

it("四条长流等待尾部时保留名额，注销后短流和新长流仍能完成", async () => {
  const gate = new EventEmitter();
  const life = new AbortController();
  let started = 0,
    queued = 0;
  const long: WebRoute = {
    path: generate,
    method: "POST",
    stream: true,
    async *read(_s, exchange) {
      if (++started <= 4) exchange?.protect?.(life.signal, () => Promise.resolve());
      exchange?.respond(200, { "content-type": "text/event-stream" });
      yield await Promise.resolve(writerBytes(...writerSuccess(writerOperation())));
      if (++queued === 4) gate.emit("full");
    }
  };
  const short: WebRoute = {
    path: WEB_ME,
    method: "GET",
    stream: false,
    async *read(_s, ex) {
      ex?.respond(401, { "content-type": "application/json" });
      yield await Promise.resolve(Buffer.from("{}"));
    }
  };
  await withWorkbenchLink(
    [long, short],
    () => owner,
    async ({ link }) => {
      await windowSize(link.session, 0);
      const full = once(gate, "full", { signal: AbortSignal.timeout(2500) });
      const batch = Array.from({ length: 4 }, () => open(link, generate));
      let shortRead: ReturnType<typeof open>;
      try {
        await full;
        const rejected = open(link, generate);
        await rejected.closed;
        expect([rejected.signal.aborted, rejected.result.status, started]).toEqual([false, 0, 4]);
        shortRead = open(link, WEB_ME);
        await once(shortRead.stream, "response", { signal: shortRead.signal });
        expect(shortRead.result.status).toBe(401);
      } finally {
        life.abort();
        await Promise.all(batch.map((r) => r.closed));
      }
      for (const r of batch)
        expect([r.signal.aborted, r.result.bytes, r.result.trailers]).toEqual([false, 0, []]);
      await windowSize(link.session, 65535);
      await shortRead.closed;
      expect(shortRead.result).toEqual({ status: 401, failed: false, bytes: 2, trailers: accepted });
      const renewed = open(link, generate);
      await renewed.closed;
      expect([renewed.result.trailers, started]).toEqual([accepted, 5]);
    }
  );
});

it.each(["迟到通过", "迟到拒绝"])("四条长流末次登录核验挂起时注销立即腾出名额，%s不补发", async (late) => {
  const gate = new EventEmitter();
  const deadline = AbortSignal.timeout(2500);
  const life = new AbortController();
  let reads = 0,
    pending = 0,
    finished = 0;
  const route: WebRoute = {
    path: generate,
    method: "POST",
    stream: true,
    async *read(_signal, exchange) {
      const old = ++reads <= 4;
      let done = false;
      if (old)
        exchange?.protect?.(life.signal, async () => {
          if (!done) return;
          const resume = once(gate, "release", { signal: deadline });
          if (++pending === 4) gate.emit("checking");
          await resume;
          finished++;
          if (late === "迟到拒绝") throw Error("迟到的核验失败");
        });
      exchange?.respond(200, { "content-type": "text/event-stream" });
      for (const part of events) yield await Promise.resolve(part);
      done = true;
    }
  };
  await withWorkbenchLink(
    [route],
    () => owner,
    async ({ link, channel }) => {
      const checking = once(gate, "checking", { signal: deadline });
      const batch = Array.from({ length: 4 }, () => open(link, generate));
      try {
        await checking;
        life.abort();
        await windowSize(link.session, 65535);
        // 绝不先放行旧查询。新请求能完成，且曾经挂起的流都已退出。
        const fifth = open(link, generate);
        await fifth.closed;
        expect([fifth.result.status, fifth.result.trailers, reads, finished]).toEqual([200, accepted, 5, 0]);
        await Promise.all(batch.map((r) => r.closed));
        expect(finished).toBe(0);
      } finally {
        gate.emit("release");
        await Promise.all(batch.map((r) => r.closed));
      }
      await windowSize(link.session, 65535);
      expect([pending, finished, deadline.aborted, channel.signal.aborted]).toEqual([4, 4, false, false]);
      for (const old of batch) expect([old.result.status, old.result.trailers]).toEqual([200, []]);
      const next = open(link, generate);
      await next.closed;
      expect([next.result.trailers, reads]).toEqual([accepted, 6]);
    }
  );
});

it.each(["首块", "后续块", "尾部", "空体尾部"])(
  "等待原登录复核时设备登记移除，%s不能沿用之前的归属",
  async (point) => {
    const gate = new EventEmitter();
    const signal = AbortSignal.timeout(2500);
    const empty = point === "空体尾部";
    let removed = false,
      reads = 0,
      written = 0;
    const parts = empty ? [] : [Buffer.from('{"ok":'), Buffer.from("true}")];
    const route: WebRoute = {
      method: "GET",
      path: WEB_ME,
      stream: false,
      async *read(_signal, exchange) {
        reads++;
        let index = 0;
        exchange?.protect?.(new AbortController().signal, async () => {
          const step = (empty ? ["首块", "空体尾部"] : ["首块", "后续块", "尾部"])[index++];
          if (step !== point) return;
          const hold = once(gate, "return", { signal });
          gate.emit("checking");
          await hold;
        });
        exchange?.respond(200, { "content-type": "application/json" });
        for (const bytes of parts) {
          yield await Promise.resolve(bytes);
          // 通道完成写入后才会继续拉取。即使重置恰好吞掉了已排队的数据，也能查出多写。
          written++;
        }
      }
    };
    await withWorkbenchLink(
      [route],
      () => (removed ? undefined : owner),
      async ({ link, channel }) => {
        const checking = once(gate, "checking", { signal });
        const target = open(link, WEB_ME);
        await checking;
        removed = true;
        gate.emit("return");
        await target.closed;
        expect([reads, signal.aborted, target.signal.aborted]).toEqual([1, false, false]);
        expect(target.result.trailers).toEqual([]);
        expect(channel.signal.aborted).toBe(true);
        expect(written).toBe(point === "首块" ? 0 : point === "后续块" ? 1 : parts.length);
        if (point === "首块") expect(target.result.status).toBe(0);
        if (point === "后续块") expect(target.result.bytes).toBeLessThanOrEqual(parts[0]?.length ?? 0);
      }
    );
  }
);
