/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：通过真实 Unix 套接字逐帧核实系统对端、公钥、委托模式、网页授权和断开后的最终状态。
 */

import { observe } from "./cli-lock-wait.ts";
import * as peer from "../../apps/api/src/cli/peer.ts";
import { sampleDevice } from "../scripts/device-sample.ts";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdtempSync, rmdirSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { afterAll, beforeAll, it, expect, vi } from "vitest";
import {
  createUuidV7,
  CliGrantSchema,
  CLI_WRITER_STATUS,
  WriterStatusSchema,
  CLI_FRAME_BYTES,
  type SshRegistry
} from "@narrative-maestro/shared";
import { z } from "zod";
import { writerStatus } from "../../apps/api/src/cli/management.ts";
import { listenCliTransport } from "../../apps/api/src/cli/transport.ts";
import type { GitContentStore } from "@narrative-maestro/core";
import { openCliFixture, revokeSingle, type CliFixture } from "./cli-fixture.ts";
import { device, entry, local, grantKey, catalogKey, trusted } from "./cli-session-fixture.ts";

let f: CliFixture;
const getFile = vi.fn<GitContentStore["getFile"]>();
beforeAll(async () => {
  f = await openCliFixture({ getFile });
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
  return { open, close, path, key, p, q, registered, state, server, record };
}
const linux = it.runIf(process.platform === "linux");
linux("空登记可检查，编号冲突拒绝，禁用只返回待清理，移除记录必须可核实", async () => {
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
    const disabled = await ready();
    expect(disabled && JSON.parse(disabled.toString())).toHaveProperty("disabled", [registered.deviceId]);
    const removed = { deviceId: registered.deviceId, fingerprint: first.fingerprint };
    expect(
      await writerStatus(f.cliService, { ...registry, devices: [], removed: [removed] })
    ).toBeUndefined();
    expect(await f.cliService.pairing.clearDevice(first)).toBe(true);
    expect(await writerStatus(f.cliService, { ...registry, devices: [], removed: [removed] })).toBeDefined();
    expect(
      await writerStatus(f.cliService, {
        ...registry,
        devices: [],
        removed: [{ ...removed, fingerprint: fingerprint() }]
      })
    ).toBeUndefined();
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
linux("专用传输账号不能直接发送管理员状态或移除请求，也不能借已登记的公钥请求管理", async () => {
  const { open, close, record, p } = await testSite();
  try {
    const transport = open(undefined, true);
    const response = await transport.send({ v: 2, op: "status" });
    expect(response).not.toHaveProperty("transportUid");
    const fake = open(JSON.stringify({ v: 2, op: "status" }), true);
    await fake.closed;
    expect(fake.receivedBytes()).toBe(0);
    const raw = removeFrame(record.deviceId);
    const denied = open(raw, true);
    await denied.closed;
    expect(denied.receivedBytes()).toBe(0);
    expect(await open().send(raw)).toHaveProperty("error_code", "request.validation_failed");
    expect((await local(f, raw)).status).toBe(400);
    expect(await open().send(p.begin)).toHaveProperty("data");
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

// 仅在本组普通用户测试中模拟这一次管理连接的 uid。业务连接仍读内核，
// 发布前另由隔离系统在真实的 root、服务和专用账号间运行完整移除。
async function manage(path: string, frame: string) {
  const identity = vi.spyOn(peer, "peerUid").mockResolvedValueOnce(0);
  const socket = connect(path);
  socket.setTimeout(4500, () => socket.destroy());
  try {
    await once(socket, "connect");
    socket.write(frame + "\n");
    let raw = "";
    for await (const part of socket) if (Buffer.isBuffer(part)) raw += part.toString();
    expect(identity).toHaveBeenCalledOnce();
    return raw ? WriterStatusSchema.parse(JSON.parse(raw)) : undefined;
  } finally {
    socket.destroy();
    identity.mockRestore();
  }
}
const removeFrame = (device_id: string) => JSON.stringify({ v: 2, op: "remove", device_id });

linux("移除只断原机的空闲前台及独立授权，另一台的另一本书不受影响，保留已交回记录", async () => {
  const { path, open, close, p, q, state, registered } = await testSite();
  try {
    const one = await f.author(),
      two = await f.author();
    const other = entry("codex");
    const second = await device(f, "另一设备", other);
    const key = fingerprint();
    await f.admin`UPDATE cli_devices SET ssh_key_fingerprint=${key} WHERE id=${second.deviceId}`;
    state.devices.push({ ...second, fingerprint: key });
    const a = open(),
      b = open(key);
    expect(await a.send(p.begin)).toHaveProperty("data");
    expect(await b.send(other.begin)).toHaveProperty("data");
    expect(await open().send(q.begin)).toHaveProperty("data");
    const approval = await f.web(one, one.grants, p.grant, grantKey());
    const grant = z.object({ data: CliGrantSchema }).parse(approval.body).data;
    expect((await f.web(two, two.grants, { ...other.grant, question: "第二本" }, grantKey())).status).toBe(
      201
    );
    const denied = await f.web(
      one,
      "/api/v1/cli-catalog-grants",
      { pair_code: q.code, session_id: q.identity.session_id, project_ids: [one.project] },
      catalogKey()
    );
    expect(denied).toMatchObject({ status: 403, body: { error_code: "cli.scope_denied" } });
    // 新网页不再签发独立书目。只在隔离库内还原旧记录，保留移除设备时的存量撤权对照。
    await f.cliService.catalog.authorize(
      { tenantId: one.tenantId, userId: one.userId },
      createHash("sha256").update(one.token).digest("hex"),
      { pairCode: q.code, pairSessionId: q.identity.session_id, projectIds: [one.project] },
      { operationType: "cli.catalog.authorize", idempotencyKey: catalogKey() }
    );
    const readOther = async () => {
      expect(await b.send(other.frame("context"))).toMatchObject({ data: { question: "第二本" } });
    };
    expect(await a.send(p.frame("context"))).toHaveProperty("data");
    await readOther();
    // 0052 后存量书目仅供本人核对、撤销。独立连接不得沿旧证明重新枚举。
    const oldCatalog = await open().send(q.frame("project.list"));
    expect(oldCatalog).toMatchObject({ error_code: "cli.grant_invalid" });
    expect(oldCatalog).not.toHaveProperty("data");
    const operation_id = createUuidV7();
    expect(
      await a.send(
        p.frame("submit", {
          operation_id,
          basis_id: grant.basis_id,
          kind: "discussion",
          executor: "antigravity",
          text: "保留一份"
        })
      )
    ).toHaveProperty("data");
    const id = registered.deviceId;
    const request = removeFrame(id);
    for (const wrong of [
      removeFrame(createUuidV7()),
      request.replace('{"v":', '{"v":2,"v":'),
      request + "\n" + request
    ]) {
      expect(await manage(path, wrong)).toBeUndefined();
    }
    expect(await a.send(p.frame("context"))).toHaveProperty("data");
    const result = await manage(path, request);
    expect(result?.disabled).toEqual([id]);
    await a.closed;
    const again = open(undefined, true);
    await again.closed;
    expect(again.receivedBytes()).toBe(0);
    await readOther();
    expect(await manage(path, request)).toEqual(result);
    const [row] = await f.admin`SELECT
       (SELECT count(*)::int FROM cli_pair_sessions WHERE device_id=${id} AND ended_at IS NOT NULL) AS ended,
       (SELECT count(*)::int FROM cli_grants WHERE id=${grant.grant_id} AND revoked_at IS NOT NULL) AS revoked,
       (SELECT count(*)::int FROM cli_catalog_grants WHERE pair_session_id=${q.identity.session_id} AND revoked_at IS NOT NULL) AS catalog,
       (SELECT count(*)::int FROM cli_contributions WHERE grant_id=${grant.grant_id} AND operation_id=${operation_id}) AS received`;
    expect(row).toEqual({ ended: 2, revoked: 1, catalog: 1, received: 1 });
    await readOther();
  } finally {
    await close();
  }
});

linux("移除待核对设备与设备激活互斥，原申请以后也不能启用", async () => {
  const { path, state, open, close } = await testSite();
  const { device: pending, test } = sampleDevice();
  state.devices.push(pending);
  try {
    const live = open(pending.fingerprint);
    expect(await live.send(test)).toHaveProperty("data");
    expect((await manage(path, removeFrame(pending.deviceId)))?.disabled).toEqual([pending.deviceId]);
    await live.closed;
    expect(await f.cliService.pairing.activateDevice(pending)).toBe(false);
    expect(await f.cliService.pairing.pendingDevices([pending])).toBeNull();
    await expect(
      f.cliService.pairing.disableDevice({ ...pending, fingerprint: fingerprint() })
    ).rejects.toThrow("受管登记不一致");
    await expect(
      f.cliService.pairing.disableDevice({ ...pending, deviceId: createUuidV7() })
    ).rejects.toThrow("受管登记不一致");
  } finally {
    await close();
  }
});

linux("已禁用后清理失败仍停止旧连接，保留拒绝状态，重试才标记清完", async () => {
  const { path, open, close, p, registered, record, state } = await testSite();
  const id = registered.deviceId;
  const claimed = { ...state, devices: [], removed: [{ deviceId: id, fingerprint: record.fingerprint }] };
  try {
    const live = open();
    expect(await live.send(p.begin)).toHaveProperty("data");
    const fail = vi
      .spyOn(f.cliService.pairing, "clearDevice")
      .mockRejectedValueOnce(new Error("模拟清理失败"));
    try {
      expect(await manage(path, removeFrame(id))).toBeUndefined();
    } finally {
      fail.mockRestore();
    }
    await live.closed;
    expect((await manage(path, CLI_WRITER_STATUS))?.disabled).toEqual([id]);
    const snapshot = async () =>
      (
        await f.admin`SELECT disabled_at IS NOT NULL AS disabled,ended_at IS NOT NULL AS ended
 FROM cli_pair_sessions s JOIN cli_devices d ON d.id=s.device_id WHERE s.id=${p.identity.session_id}`
      )[0];
    expect(await snapshot()).toEqual({ disabled: true, ended: false });
    // 文件先恢复到了“已移除”，数据库仍保留未清理的委托，不能报告已完成。
    expect.soft(await writerStatus(f.cliService, claimed)).toBeUndefined();
    const a = await f.author();
    expect((await f.web(a, a.grants, p.grant, grantKey())).status).not.toBe(201);
    expect((await manage(path, removeFrame(id)))?.disabled).toEqual([id]);
    expect(await snapshot()).toEqual({ disabled: true, ended: true });
    expect(await writerStatus(f.cliService, claimed)).toBeDefined();
  } finally {
    await close();
  }
});

for (const locked of [false, true]) {
  linux(
    locked
      ? "已锁原设备的在途交稿先提交，随后移除仍只保留一份"
      : "在途交稿尚在等作品锁，先禁用设备后写入失败",
    async () => {
      const { close, q, record } = await testSite();
      try {
        const a = await f.author();
        const send = trusted(f, record);
        expect((await send(q.begin)).status).toBe(201);
        const web = await f.web(a, a.grants, q.grant, grantKey());
        const grant = z.object({ data: CliGrantSchema }).parse(web.body).data;
        const operation_id = createUuidV7();
        const frame = q.frame("submit", {
          operation_id,
          basis_id: grant.basis_id,
          executor: "antigravity",
          kind: "discussion",
          text: "锁等待中的一份"
        });
        let request: ReturnType<typeof send> | undefined, disable: Promise<boolean> | undefined;
        await f.admin.begin(async (tx) => {
          if (locked) await tx`LOCK TABLE cli_contributions IN ACCESS EXCLUSIVE MODE`;
          else await tx`SELECT 1 FROM projects WHERE id=${a.project} FOR UPDATE`;
          request = send(frame);
          await observe(tx);
          disable = f.cliService.pairing.disableDevice(record);
          if (locked) await observe(tx, 2);
          else expect(await disable).toBe(true);
        });
        expect(await disable).toBe(true);
        expect((await request)?.status).toBe(locked ? 201 : 401);
        expect(await f.cliService.pairing.clearDevice(record)).toBe(true);
        expect((await send(frame)).status).toBe(401);
        const [state] =
          await f.admin`SELECT count(*)::int AS n FROM cli_contributions WHERE operation_id=${operation_id} AND grant_id=${grant.grant_id}`;
        expect(state?.["n"]).toBe(locked ? 1 : 0);
      } finally {
        await close();
      }
    }
  );
}
linux("离线移除后新登记取得不同编号，原委托不得转移，单书到期保留设备和入口", async () => {
  const { open, close, path, q, record, state } = await testSite();
  try {
    const a = await f.author();
    const grant = async (input: typeof q) => {
      expect(await open().send(input.begin)).toHaveProperty("data");
      const web = await f.web(a, a.grants, input.grant, grantKey());
      return z.object({ data: CliGrantSchema }).parse(web.body).data;
    };
    const first = await grant(q);
    await f.admin`UPDATE cli_grants SET expires_at=clock_timestamp() WHERE id=${first.grant_id}`;
    expect(await open().send(q.frame("context"))).toHaveProperty("error_code", "cli.grant_invalid");
    expect(await f.cliService.pairing.deviceStates(state)).toEqual({ pending: [], disabled: [] });
    const fresh = entry("antigravity", "independent", q.registration.entry_id);
    expect(await open().send(fresh.begin)).toHaveProperty("data");
    const b = await f.author();
    expect((await f.web(b, b.grants, fresh.grant, grantKey())).status).toBe(201);
    const last = open();
    expect(await last.send(fresh.frame("context"))).toHaveProperty("data");
    await last.closed;
    expect((await manage(path, removeFrame(record.deviceId)))?.disabled).toEqual([record.deviceId]);
    const retry = open(undefined, true);
    await retry.closed;
    expect(retry.receivedBytes()).toBe(0);
    const replacement = { ...record, deviceId: createUuidV7(), fingerprint: fingerprint() };
    await f.admin`INSERT INTO cli_devices(id,ssh_key_fingerprint,display_name) VALUES(${replacement.deviceId},${replacement.fingerprint},'受限入口')`;
    state.devices = [replacement];
    state.removed = [{ deviceId: record.deviceId, fingerprint: record.fingerprint }];
    expect(await f.cliService.pairing.deviceStates(state)).toEqual({ pending: [], disabled: [] });
    expect(await open(replacement.fingerprint).send(fresh.frame("context"))).toHaveProperty(
      "error_code",
      "cli.grant_invalid"
    );
    expect(
      await open(replacement.fingerprint).send(
        entry("antigravity", "independent", q.registration.entry_id).begin
      )
    ).toHaveProperty("data");
  } finally {
    await close();
  }
});

linux.each(["断开", "停服"])("Unix 套接字%s立即中止取材并等待文件读取收尾", async (mode) => {
  const { open, close, p, server } = await testSite();
  const gitRef = "a".repeat(40);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  getFile.mockReset().mockImplementation(async () => {
    await gate;
    return { content: "模拟稿", lastCommitSha: gitRef, blobSha: "b".repeat(40) };
  });
  let closing: Promise<void> | undefined;
  try {
    const a = await f.author(),
      c = open();
    await f.admin`UPDATE chapters SET git_ref=${gitRef} WHERE id=${a.chapter}`;
    expect(await c.send(p.begin)).toHaveProperty("data");
    const materials = [{ kind: "chapter", id: a.chapter, revision: 1 }];
    expect((await f.web(a, a.grants, { ...p.grant, materials }, grantKey())).status).toBe(201);
    const bytes = c.receivedBytes();
    // 本端主动销毁 socket 时没有可供 readline 消费的结束帧。直接核对收到的字节数。
    c.socket.write(JSON.stringify(p.frame("context")) + "\n");
    await vi.waitFor(() => {
      expect(getFile).toHaveBeenCalledTimes(1);
    });
    if (mode === "断开") c.socket.destroy();
    let finished = false;
    if (mode === "停服")
      closing = server.close().then(() => {
        finished = true;
      });
    await vi.waitFor(() => {
      expect(getFile.mock.calls[0]?.[3]?.executionSignal?.aborted).toBe(true);
    });
    expect(finished).toBe(false);
    release();
    await c.closed;
    expect(c.receivedBytes()).toBe(bytes);
    await closing;
  } finally {
    release();
    await close();
    await closing;
    getFile.mockReset();
  }
});

linux("关闭连接后才完成的在途读取不交付正文", async () => {
  const { open, close, path, p, record } = await testSite();
  const original = f.cliService.context.bind(f.cliService);
  const gate = () => {
    let resolve: () => void = () => {
      throw new Error("尚未挂起");
    };
    const promise = new Promise<void>((done) => {
      resolve = () => {
        done();
      };
    });
    return { promise, resolve };
  };
  const arrived = gate(),
    release = gate(),
    done = gate();
  const hold = vi.spyOn(f.cliService, "context").mockImplementationOnce(async (source) => {
    const result = await original(source);
    arrived.resolve();
    await release.promise;
    done.resolve();
    return result;
  });
  try {
    const a = await f.author(),
      conn = open();
    expect(await conn.send(p.begin)).toHaveProperty("data");
    expect((await f.web(a, a.grants, p.grant, grantKey())).status).toBe(201);
    const before = conn.receivedBytes();
    const read = conn.send(p.frame("context"));
    await arrived.promise;
    expect((await manage(path, removeFrame(record.deviceId)))?.disabled).toEqual([record.deviceId]);
    await conn.closed;
    release.resolve();
    await done.promise;
    expect(await read).toBeUndefined();
    expect(conn.receivedBytes()).toBe(before);
  } finally {
    release.resolve();
    hold.mockRestore();
    await close();
  }
});
linux("移除时数据库未实际清掉本人确认信息不能宣称成功", async () => {
  const { path, close, record } = await testSite();
  const id = record.deviceId;
  try {
    await f.admin`UPDATE cli_devices SET hello_public_key='fixture' WHERE id=${id}`;
    await f.admin`CREATE FUNCTION public.test_incomplete_cleanup() RETURNS trigger LANGUAGE plpgsql AS $body$
    BEGIN
      IF OLD.disabled_at IS NOT NULL AND NEW.hello_public_key IS NULL THEN RETURN NULL; END IF;
      RETURN NEW;
    END
    $body$`;
    await f.admin`CREATE TRIGGER test_incomplete BEFORE UPDATE ON cli_devices FOR EACH ROW EXECUTE FUNCTION test_incomplete_cleanup()`;
    try {
      expect.soft(await manage(path, removeFrame(id))).toBeUndefined();
      const [row] =
        await f.admin`SELECT disabled_at IS NOT NULL AS disabled,hello_public_key IS NOT NULL AS remains FROM cli_devices WHERE id=${id}`;
      expect(row).toEqual({ disabled: true, remains: true });
    } finally {
      await f.admin`DROP TRIGGER test_incomplete ON cli_devices`;
      await f.admin`DROP FUNCTION public.test_incomplete_cleanup()`;
    }
    expect((await manage(path, removeFrame(id)))?.disabled).toEqual([id]);
    const [row] = await f.admin`SELECT hello_public_key IS NULL AS cleared FROM cli_devices WHERE id=${id}`;
    expect(row?.["cleared"]).toBe(true);
  } finally {
    await close();
  }
});
