/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：通过真实 Unix 套接字逐帧核实系统对端、公钥、委托模式、网页授权和断开后的最终状态。
 */

import { sampleDevice } from "../scripts/device-sample.ts";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdtempSync, rmdirSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { afterAll, beforeAll, it, expect } from "vitest";
import { createUuidV7, CliGrantSchema, CLI_FRAME_BYTES, type SshRegistry } from "@narrative-maestro/shared";
import { z } from "zod";
import { listenCliTransport, writerStatus } from "../../apps/api/src/cli/transport.ts";
import { openCliFixture, revokeSingle, type CliFixture } from "./cli-fixture.ts";
import { device, entry, local, grantKey } from "./cli-session-fixture.ts";

let f: CliFixture;
beforeAll(async () => {
  f = await openCliFixture();
});
afterAll(async () => {
  await f.close();
});

const fingerprint = () => "SHA256:" + randomBytes(32).toString("base64").slice(0, -1);
function link(path: string, key: string, allowReset: boolean) {
  const socket = connect(path);
  const errors: string[] = [];
  socket.on("error", (e: NodeJS.ErrnoException) => {
    errors.push(e.code ?? "未知错误");
  });
  const closed = new Promise<void>((resolve) =>
    socket.once("close", () => {
      resolve();
    })
  );
  let bytes = 0;
  socket.on("data", (chunk: Buffer) => {
    bytes += chunk.length;
  });
  const lines = createInterface({ input: socket });
  const reader = lines[Symbol.asyncIterator]();
  socket.write(key + "\n");
  const send = async (frame: object | string): Promise<unknown> => {
    socket.write((typeof frame === "string" ? frame : JSON.stringify(frame)) + "\n");
    const line = await reader.next();
    if (line.done) return;
    return JSON.parse(z.string().parse(line.value)) as unknown;
  };
  return { socket, send, closed, errors, allowReset, receivedBytes: () => bytes };
}
async function testSite() {
  const p = entry("antigravity"),
    q = entry("antigravity", "independent", p.registration.entry_id);
  const registered = await device(f, "受限入口", p);
  const key = fingerprint();
  await f.admin`UPDATE cli_devices SET ssh_key_fingerprint=${key} WHERE id=${registered.deviceId}`;
  const record = { ...registered, fingerprint: key };
  const state: SshRegistry = { transportUid: process.getuid?.() ?? -1, devices: [record] };
  const dir = mkdtempSync(join(tmpdir(), "nm-transport-"));
  const path = join(dir, "test.sock");
  const server = await listenCliTransport(f.cliService, { path, registry: () => state });
  const clients: ReturnType<typeof link>[] = [];
  const open = (hash = key, allowReset = false) => {
    const conn = link(path, hash, allowReset);
    clients.push(conn);
    return conn;
  };
  const close = async () => {
    for (const c of clients) c.socket.destroy();
    await server.close();
    await Promise.all(clients.map((c) => c.closed));
    expect(existsSync(path)).toBe(false);
    rmdirSync(dir);
    for (const c of clients)
      expect(c.errors.filter((code) => !c.allowReset || code !== "ECONNRESET")).toEqual([]);
  };
  return { open, close, key, p, q, registered, state, server, record };
}
const linux = it.runIf(process.platform === "linux");
linux("空登记可检查，磁盘和写作服务中的设备编号或禁用状态不一致时不给就绪回执", async () => {
  const { close, state, registered } = await testSite();
  try {
    const registry = { ...state, transportUid: 750 };
    const ready = () => writerStatus(f.cliService, registry);
    expect(await writerStatus(f.cliService, { ...registry, devices: [] })).toBeDefined();
    expect(await ready()).toBeDefined();
    const first = registry.devices.at(0);
    if (!first) throw new Error("缺少测试登记");
    registry.devices = [{ ...first, deviceId: createUuidV7() }];
    expect.soft(await ready()).toBeUndefined();
    registry.devices = [first];
    await f.admin`UPDATE cli_devices SET disabled_at=clock_timestamp() WHERE id=${registered.deviceId}`;
    expect.soft(await ready()).toBeUndefined();
  } finally {
    await close();
  }
});

linux("预登记只能在同一公钥和连接按序核对激活，确认与重试均无作品委托", async () => {
  const { open, close, state } = await testSite();
  const { device: pending, test, activate, answer, entry_id } = sampleDevice();
  const key = pending.fingerprint;
  state.devices.push(pending);
  const count = async () =>
    (
      await f.admin`SELECT
  (SELECT count(*)::int FROM cli_devices WHERE id=${pending.deviceId}) AS devices,
  (SELECT count(*)::int FROM cli_pair_sessions WHERE device_id=${pending.deviceId}) AS sessions`
    )[0];
  const check = async () => {
    const c = open(key);
    const output = await c.send(test);
    expect(
      z
        .object({ data: z.strictObject({ v: z.literal(2), host_key: z.literal(answer.data.host_key) }) })
        .safeParse(output).success
    ).toBe(true);
    return c;
  };
  const invalid = { error_code: "cli.grant_invalid" };
  const token = entry("antigravity", "independent", entry_id);
  try {
    expect(await f.cliService.pairing.pendingDevices(state.devices)).toEqual([pending.deviceId]);
    expect((await local(f, test)).status).toBe(400);
    expect((await local(f, activate)).status).toBe(400);
    expect(await open(key).send(token.begin)).toMatchObject(invalid);
    expect(await open(key).send(activate)).toMatchObject(invalid);
    expect(await open().send(test)).toMatchObject(invalid);
    expect(await open(key).send({ ...test, request_sha256: "f".repeat(64) })).toMatchObject(invalid);
    for (const bad of [
      { ...test, command: "ignored" },
      { ...test, v: 1 },
      { ...test, device_id: pending.deviceId },
      JSON.stringify(test).replace('{"v":', '{"v":2,"v":')
    ])
      expect(await open(key).send(bad)).toHaveProperty("error_code", "request.validation_failed");
    const misleading = await check();
    expect(await misleading.send(token.begin)).toHaveProperty("error_code", "request.validation_failed");
    await misleading.closed;
    const swap = await check();
    expect(await swap.send({ ...activate, answer_sha256: "c".repeat(64) })).toMatchObject(invalid);
    await swap.closed;
    const a = await check(),
      b = await check();
    expect(await open(key).send(activate)).toMatchObject(invalid);
    expect(await count()).toEqual({ devices: 0, sessions: 0 });
    for (const value of await Promise.all([a.send(activate), b.send(activate)]))
      expect(value).toMatchObject({ data: { activated: true } });
    await Promise.all([a.closed, b.closed]);
    const retry = await check();
    expect(await retry.send(activate)).toMatchObject({ data: { activated: true } });
    await retry.closed;
    expect(await count()).toEqual({ devices: 1, sessions: 0 });
    expect(await f.cliService.pairing.pendingDevices(state.devices)).toEqual([]);
    expect(await open(key).send(token.begin)).toHaveProperty("data");
    const changed = await check();
    await f.admin`UPDATE cli_devices SET disabled_at=clock_timestamp() WHERE id=${pending.deviceId}`;
    expect(await changed.send(activate)).toMatchObject(invalid);
    expect(await open(key).send(test)).toMatchObject(invalid);
    expect(await open(key).send(token.frame("status"))).toMatchObject(invalid);
    expect(await count()).toEqual({ devices: 1, sessions: 1 });
  } finally {
    await close();
  }
});

linux("独立结束只允许原设备和原入口回查同一回执，停用设备后立即拒绝", async () => {
  const { open, close, q, registered, record } = await testSite();
  try {
    const a = await f.author();
    const once = async (frame: object) => {
      const c = open();
      const response = await c.send(frame);
      await c.closed;
      return response;
    };
    const done = q.frame("auth.logout", { operation_id: createUuidV7() });
    const invalid = { error_code: "cli.grant_invalid" };
    expect(await once(q.begin)).toHaveProperty("data");
    expect(await once(done)).toMatchObject(invalid);
    expect((await f.web(a, a.grants, q.grant, grantKey())).status).toBe(201);
    record.entries = [{ entryId: createUuidV7(), assistant: q.registration.assistant }];
    expect(await once(done)).toMatchObject(invalid);
    record.entries = registered.entries;
    expect(await once(q.frame("status"))).toHaveProperty("data");
    expect(await once(done)).toMatchObject({ data: { ended: true } });
    expect(await once(done)).toMatchObject({ data: { ended: true } });
    expect(await once(q.frame("context"))).toMatchObject(invalid);
    await f.admin`UPDATE cli_devices SET disabled_at=clock_timestamp() WHERE id=${registered.deviceId}`;
    expect(await once(done)).toMatchObject(invalid);
  } finally {
    await close();
  }
});
linux("专用传输账号不能直接发送管理员状态请求，也不能借已登记的公钥请求管理", async () => {
  const { open, close } = await testSite();
  try {
    const transport = open(undefined, true);
    const response = await transport.send({ v: 2, op: "status" });
    expect(response).not.toHaveProperty("transportUid");
    const fake = open(JSON.stringify({ v: 2, op: "status" }), true);
    await fake.closed;
    expect(fake.receivedBytes()).toBe(0);
  } finally {
    await close();
  }
});
linux("前台绑定本连接，原登录授权后才能读取，另开连接、旧入口和撤权后均拒绝", async () => {
  const { open, close, p } = await testSite();
  try {
    const a = await f.author();
    const first = open();
    expect(await first.send(p.begin)).toMatchObject({ data: { session_id: p.identity.session_id } });
    expect(await first.send(p.frame("status"))).toMatchObject({ data: { state: "pending" } });
    expect(await open().send(p.frame("status"))).toMatchObject({ error_code: "cli.grant_invalid" });
    const granted = await f.web(a, a.grants, { ...p.grant, expected_grant_id: null }, grantKey());
    const { grant_id } = z.object({ data: CliGrantSchema }).parse(granted.body).data;
    expect(await first.send(p.frame("context"))).toMatchObject({ data: { question: p.grant.question } });
    expect((await local(f, p.frame("context"))).status).toBe(401);
    expect(await open().send(p.frame("context"))).toMatchObject({ error_code: "cli.grant_invalid" });
    await revokeSingle(f, a, grant_id);
    expect(await first.send(p.frame("context"))).toMatchObject({ error_code: "cli.grant_invalid" });
    await first.closed;
  } finally {
    await close();
  }
});
linux("同一连接可以重试待确认申请，期限不变，断开后不能把原申请接到另一条连接", async () => {
  const { open, close, p } = await testSite();
  try {
    const conn = open();
    const pending = z.object({ data: z.object({ pending_until: z.iso.datetime() }) });
    const first = pending.parse(await conn.send(p.begin));
    const again = await conn.send(p.begin);
    conn.socket.end();
    await conn.closed;
    const other = await open().send(p.begin);
    expect.soft(pending.safeParse(again).data).toEqual(first);
    expect(other).toMatchObject({ error_code: "cli.grant_invalid" });
  } finally {
    await close();
  }
});
linux("同一待确认前台并发登记，网页签发后只允许其中一条连接读稿", async () => {
  const { open, close, p } = await testSite();
  try {
    const a = await f.author();
    const connections = [open(), open()];
    const pair = await Promise.all(connections.map((c) => c.send(p.begin)));
    const active = connections.filter(
      (_, i) =>
        z.object({ data: z.object({ session_id: z.literal(p.identity.session_id) }) }).safeParse(pair[i])
          .success
    );
    const granted = await f.web(a, a.grants, { ...p.grant, expected_grant_id: null }, grantKey());
    expect(granted.status).toBe(201);
    const reads = await Promise.all(active.map((c) => c.send(p.frame("context"))));
    const ok = reads.filter(
      (row) => z.object({ data: z.object({ question: z.literal(p.grant.question) }) }).safeParse(row).success
    );
    expect(ok.length).toBe(1);
    expect(active).toHaveLength(1);
    expect(pair).toContainEqual(expect.objectContaining({ error_code: "cli.grant_invalid" }));
  } finally {
    await close();
  }
});
linux("独立请求每次关闭，按原委托核对启用状态和入口，另一个设备不能借用", async () => {
  const { open, close, q, state, registered, record } = await testSite();
  try {
    const single = open();
    expect(await single.send(q.begin)).toMatchObject({ data: { session_id: q.identity.session_id } });
    await single.closed;
    const second = open();
    expect(await second.send(q.frame("status"))).toMatchObject({ data: { state: "pending" } });
    await second.closed;
    const wrong = fingerprint();
    state.devices.push({ ...registered, deviceId: createUuidV7(), fingerprint: wrong });
    expect(await open(wrong).send(q.frame("status"))).toMatchObject({ error_code: "cli.grant_invalid" });
    record.entries = [{ entryId: createUuidV7(), assistant: q.registration.assistant }];
    expect(await open().send(q.frame("status"))).toMatchObject({ error_code: "cli.grant_invalid" });
    record.entries = registered.entries;
    await f.admin`UPDATE cli_devices SET disabled_at=now() WHERE id=${registered.deviceId}`;
    expect(await open().send(q.frame("status"))).toMatchObject({ error_code: "cli.grant_invalid" });
  } finally {
    await close();
  }
});
linux("只信实际公钥和系统对端。伪造额外身份、重复字段、旧版内容和跨委托请求一律拒绝", async () => {
  const { open, close, p, q, state, registered, key, record } = await testSite();
  try {
    for (const bad of [
      { ...p.begin, device_id: registered.deviceId },
      { op: "status", v: 1 },
      JSON.stringify(p.begin).replace('{"v":', '{"v":2,"v":')
    ]) {
      expect(await open().send(bad)).toMatchObject({ error_code: "request.validation_failed" });
    }
    expect(await open(fingerprint()).send(p.begin)).toMatchObject({ error_code: "cli.grant_invalid" });
    record.fingerprint = fingerprint();
    expect(await open(record.fingerprint).send(p.begin)).toMatchObject({ error_code: "cli.grant_invalid" });
    record.fingerprint = key;
    const same = open();
    expect(await same.send(p.begin)).toMatchObject({ data: { session_id: p.identity.session_id } });
    expect(await same.send(q.begin)).toMatchObject({ error_code: "cli.grant_invalid" });
    await same.closed;
    state.transportUid++;
    const rejected = open(key, true);
    rejected.socket.write(JSON.stringify(q.begin) + "\n");
    await rejected.closed;
    const [result] =
      await f.admin`SELECT count(*)::int AS total FROM cli_pair_sessions WHERE id=${q.identity.session_id}`;
    expect(result?.["total"]).toBe(0);
  } finally {
    await close();
  }
});
linux("中断、帧的精确大小和多次停服均不留下套接字", async () => {
  const { open, close, p, server, key } = await testSite();
  try {
    const exact = JSON.stringify(p.begin).padEnd(CLI_FRAME_BYTES, " ");
    expect(await open().send(exact)).toMatchObject({ data: { session_id: p.identity.session_id } });
    const tooLong = open();
    const error = z.strictObject({
      error_code: z.literal("request.body_too_large"),
      params: z.strictObject({ max_bytes: z.literal(CLI_FRAME_BYTES) }),
      request_id: z.uuid(),
      trace_id: z.uuid()
    });
    expect(error.safeParse(await tooLong.send(exact + " ")).success).toBe(true);
    await tooLong.closed;
    const left = open(key, true);
    await once(left.socket, "connect");
    left.socket.write("{");
    await Promise.all([server.close(), server.close()]);
    await left.closed;
  } finally {
    await close();
  }
});
