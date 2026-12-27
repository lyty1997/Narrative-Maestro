/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证公开申请和答复的原字节、文件边界、本人确认公钥、重复登记和先测试后激活的顺序。
 */

import { generateKeyPairSync } from "node:crypto";
import { linkSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, expect } from "vitest";
import { DEVICE_BYTES, createUuidV7, DeviceCheckSchema } from "@narrative-maestro/shared";
import {
  deviceAnswer,
  deviceRegistry,
  deviceRequest,
  sshFingerprint,
  transfer
} from "../../packages/core/src/services/cli-device.ts";
import { removalPlan } from "../../scripts/remote/remove.ts";
import { authorizedKey } from "../../scripts/remote/restrictions.ts";
import { keysMatch } from "../../scripts/remote/installation.ts";
import { priorAnswer } from "../../scripts/remote/approve.ts";
import { exportPublic, publicInput } from "../../scripts/native/public-files.ts";
import { handshake } from "../../scripts/native/wizard.ts";
import { digest } from "../../scripts/native/package.ts";
import { ephemeral, sampleDevice } from "./device-sample.ts";

it("以原始 UTF-8 字节计数并核对两端摘要，空白字符也参与防重", () => {
  const { request, answer, device } = sampleDevice();
  const registry = { transportUid: 12345, devices: [device] };
  expect(priorAnswer(registry, request)).toEqual(answer);
  const exact = " ".repeat(DEVICE_BYTES - Buffer.byteLength(request.raw)) + request.raw;
  expect(deviceRequest(exact).sha256).toBe(digest(exact));
  expect(deviceRequest(exact).data).toEqual(request.data);
  expect(() => deviceRequest(exact + " ")).toThrow();
  expect(() => priorAnswer(registry, deviceRequest(exact))).toThrow("同号");
  expect(() =>
    priorAnswer(registry, deviceRequest(JSON.stringify({ ...request.data, request_id: createUuidV7() })))
  ).toThrow("公钥");
  expect(() => deviceAnswer(answer.raw, deviceRequest(exact))).toThrow();
  expect(deviceAnswer(answer.raw + " ", request).sha256).not.toBe(answer.sha256);
});
it("拒绝无效编码、重复成员、版本不符、同号入口、控制字符和指令字段", () => {
  const { request, answer, test } = sampleDevice();
  const { raw, data } = request;
  for (const bad of [
    Buffer.concat([Buffer.from(raw), Buffer.from([255])]),
    "\ufeff" + raw,
    raw.replace("{", '{"v":1,'),
    raw.replace('"entry_id"', '"\\u0065ntry_id":0,"entry_id"'),
    raw.replace("临时电脑", "\\ud800"),
    raw.replace("临时电脑", "\\u001b"),
    JSON.stringify({ ...data, v: 1 }),
    JSON.stringify({ ...data, entries: [...data.entries, ...data.entries] }),
    JSON.stringify({ ...data, argv: [] }),
    JSON.stringify({ ...data, ssh_public_key: data.ssh_public_key + " opt" })
  ])
    expect(() => deviceRequest(bad)).toThrow();
  const quoted = JSON.stringify({ ...data, device_name: '我的 "电脑": \\ 📖' });
  expect(deviceRequest(quoted).sha256).toBe(digest(quoted));
  for (const change of [
    { host_key: data.ssh_public_key },
    { host: "--host" },
    { port: 0 },
    { account: "other" },
    { device_id: "" },
    { command: "extra" },
    { options: {} },
    { request_id: createUuidV7() }
  ])
    expect(() => deviceAnswer(JSON.stringify({ ...answer.data, ...change }), request)).toThrow();
  expect(() =>
    transfer(JSON.stringify({ ...test, device_id: answer.data.device_id }), DeviceCheckSchema)
  ).toThrow();
  expect(() =>
    transfer(JSON.stringify(test).replace("{", '{"op":"device.activate",'), DeviceCheckSchema)
  ).toThrow();
});
it("可选的本人确认公钥需要完整且规范的 RSA SPKI", () => {
  const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 })
    .publicKey.export({ type: "spki", format: "der" })
    .toString("base64url");
  const other = generateKeyPairSync("ed25519")
    .publicKey.export({ type: "spki", format: "der" })
    .toString("base64url");
  expect(sampleDevice(rsa).request.data.hello_public_key).toBe(rsa);
  for (const key of [other, rsa + "AA", "", rsa.slice(4)]) expect(() => sampleDevice(key)).toThrow();
});
it("受管设备核对入口、申请、设备号、公钥和答复，不允许登记再解释", () => {
  const { device, request, answer } = sampleDevice();
  const raw = (change: object) => JSON.stringify({ transportUid: 1001, devices: [{ ...device, ...change }] });
  expect(deviceRegistry(raw({})).devices).toEqual([device]);
  for (const change of [
    { fingerprint: sshFingerprint(ephemeral()) },
    { deviceId: createUuidV7() },
    { entries: [{ entryId: createUuidV7(), assistant: "codex" }] },
    { enrollment: { request: request.raw + " ", answer: answer.raw } }
  ])
    expect(() => deviceRegistry(raw(change))).toThrow();
});
it("粘贴、文件逐字一致，超限、相对路径、链接和覆盖原件均被拒绝", () => {
  const dir = mkdtempSync(join(tmpdir(), "nm-device-"));
  try {
    const { request } = sampleDevice();
    const id = request.data.request_id;
    const file = exportPublic(dir, "request", id, request.raw);
    expect(() => exportPublic(dir, "request", id, "changed")).toThrow();
    expect(publicInput(file)).toEqual(publicInput(request.raw));
    const alias = join(dir, "alias");
    linkSync(file, alias);
    expect(() => publicInput(file)).toThrow();
    unlinkSync(alias);
    symlinkSync(file, alias);
    expect(() => publicInput(alias)).toThrow();
    expect(() => publicInput("./alias")).toThrow();
    writeFileSync(file, Buffer.alloc(DEVICE_BYTES + 1));
    expect(() => publicInput(file)).toThrow();
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});

function checked() {
  const { request, answer, test, activate } = sampleDevice();
  const { host, port, account, device_id, host_key, writer_name: name } = answer.data;
  const target = { kind: "ssh" as const, host, port, account, device_id, host_key, name };
  const match = { request, answer, folder: "", destination: "", installed: false, target };
  const meta = { request_id: createUuidV7(), trace_id: createUuidV7() };
  const good = { v: 2, host_key };
  const reply = (data: unknown) => Buffer.from(JSON.stringify({ data, meta }));
  const sent: unknown[] = [];
  function channel(first: Buffer, second = reply({ activated: true })) {
    return {
      exchange(body: string) {
        sent.push(JSON.parse(body));
        return Promise.resolve(sent.length === 1 ? first : second);
      },
      close() {
        return Promise.resolve();
      }
    };
  }
  return { match, good, sent, reply, channel, test, activate };
}
it("只发送原始双端摘要，同一连接先测试后确认，三次检查本机登记", async () => {
  const { match, good, sent, reply, channel, test, activate } = checked();
  let checks = 0;
  await handshake(match, channel(reply(good)), () => {
    checks++;
  });
  expect(sent).toEqual([test, activate]);
  expect(checks).toBe(3);
});
it("重复 auth 只核验原主机，成功和身份变化均不重发激活", async () => {
  const { match, good, sent, reply, channel, test } = checked();
  await handshake(match, channel(reply(good)), () => undefined, "verify");
  expect(sent).toEqual([test]);
  sent.length = 0;
  await expect(
    handshake(match, channel(reply({ ...good, host_key: ephemeral() })), () => undefined, "verify")
  ).rejects.toThrow("写作机身份变化");
  expect(sent).toEqual([test]);
});
it("写作机身份或版本不合、夹带内容、本机中途变更均不发激活", async () => {
  const { match, good, sent, reply, channel, test } = checked();
  for (const value of [
    { ...good, v: 1 },
    { ...good, host_key: ephemeral() },
    { ...good, title: "不应读取" },
    { activated: true }
  ]) {
    sent.length = 0;
    await expect(handshake(match, channel(reply(value)), () => undefined)).rejects.toThrow();
    expect(sent).toEqual([test]);
  }
  sent.length = 0;
  await expect(
    handshake(match, channel(reply(good)), () => {
      if (sent.length) throw new Error("已改变");
    })
  ).rejects.toThrow("已改变");
  expect(sent).toEqual([test]);
});
it("未取得确定的激活回执不得报告成功", async () => {
  const { match, good, sent, reply, channel, test, activate } = checked();
  for (const value of [
    reply({ activated: false }),
    Buffer.from("{}"),
    Buffer.alloc(DEVICE_BYTES + 1),
    Buffer.concat([reply({ activated: true }), Buffer.from("\n")])
  ]) {
    sent.length = 0;
    await expect(handshake(match, channel(reply(good), value), () => undefined)).rejects.toThrow();
    expect(sent).toEqual([test, activate]);
  }
});

it("管理清单与申请使用同样的重复字段核对，不按后写入的字段覆盖登记", () => {
  const { device } = sampleDevice();
  const raw = JSON.stringify({ transportUid: 1001, devices: [device] });
  expect(() => deviceRegistry(raw.replace("{", '{"devices":[],'))).toThrow();
  expect(() => deviceRegistry(raw.replace('"deviceId":', '"device\\u0049d":"error","deviceId":'))).toThrow();
});
it("大小写不同的 UUID 仍标识同一台电脑，不能用两个公钥登记", () => {
  const { device } = sampleDevice();
  const deviceId = "aaaaaaaa-0000-4000-8100-111111111111";
  const prior = { deviceId, entries: device.entries, fingerprint: device.fingerprint };
  const other = { ...prior, deviceId: deviceId.toUpperCase(), fingerprint: sshFingerprint(ephemeral()) };
  expect(() => deviceRegistry(JSON.stringify({ transportUid: 1001, devices: [prior, other] }))).toThrow();
});
it("申请电脑名和写作机名都只能显示一行", () => {
  const { request, answer } = sampleDevice();
  for (const name of ["书\u2028房", "书\u2029房"]) {
    expect(() => deviceRequest(JSON.stringify({ ...request.data, device_name: name }))).toThrow();
    expect(() => deviceAnswer(JSON.stringify({ ...answer.data, writer_name: name }), request)).toThrow();
  }
});

it("移除仅影响选定设备，先删过它的公钥也可收尾，原登记只留防重编号和摘要", () => {
  const first = sampleDevice(),
    second = sampleDevice();
  const registry = { transportUid: 12345, devices: [first.device, second.device] };
  const key = authorizedKey(first.request.data.ssh_public_key);
  const other = authorizedKey(second.request.data.ssh_public_key);
  const plan = removalPlan(registry, first.device.deviceId, key + other);
  expect(plan.remaining).toBe(other);
  expect(keysMatch(plan.after, other)).toBe(true);
  expect(plan.after.removed).toEqual([
    {
      deviceId: first.device.deviceId,
      fingerprint: first.device.fingerprint,
      request: { id: first.request.data.request_id, sha256: first.request.sha256 }
    }
  ]);
  expect(plan.after.devices).toEqual([second.device]);
  expect(plan.data.includes(first.request.data.ssh_public_key)).toBe(false);
  expect(plan.data.includes(first.device.entries[0]?.entryId ?? "")).toBe(false);
  expect(removalPlan(registry, first.device.deviceId, other)).toEqual(plan);
  expect(removalPlan(registry, first.device.deviceId, other + key)).toEqual(plan);
  expect(() => priorAnswer(plan.after, first.request)).toThrow("已移除");
  const newKey = deviceRequest(JSON.stringify({ ...first.request.data, ssh_public_key: ephemeral() }));
  expect(() => priorAnswer(plan.after, newKey)).toThrow("已移除");
  const oldKey = deviceRequest(JSON.stringify({ ...first.request.data, request_id: createUuidV7() }));
  expect(() => priorAnswer(plan.after, oldKey)).toThrow("已移除");
  expect(priorAnswer(plan.after, second.request)).toEqual(second.answer);
  expect(priorAnswer(plan.after, sampleDevice().request)).toBeUndefined();
  expect(() => deviceRegistry(JSON.stringify({ ...plan.after, devices: registry.devices }))).toThrow();
  expect(() =>
    deviceRegistry(JSON.stringify({ ...plan.after, removed: [...plan.after.removed, ...plan.after.removed] }))
  ).toThrow();
  const empty = removalPlan(plan.after, second.device.deviceId, other);
  expect(empty.remaining).toBe("");
  expect(keysMatch(empty.after, "")).toBe(true);
});
it("移除遇到公钥冲突、重复行或尾行不完整，一概不重写清单", () => {
  const first = sampleDevice(),
    second = sampleDevice();
  const registry = { transportUid: 12345, devices: [first.device, second.device] };
  const key = authorizedKey(first.request.data.ssh_public_key);
  const other = authorizedKey(second.request.data.ssh_public_key);
  for (const keys of [
    other + key + key,
    other + authorizedKey(ephemeral()),
    key + other.trim(),
    key + other + "\n",
    other + " " + key
  ])
    expect(() => removalPlan(registry, first.device.deviceId, keys)).toThrow();
  expect(() => removalPlan(registry, createUuidV7(), key + other)).toThrow();
});

it("两台电脑的公钥都已缺失时仍可逐台禁用，保留未选中的登记且不补回丢失的公钥", () => {
  const first = sampleDevice(),
    second = sampleDevice();
  const registry = { transportUid: 12345, devices: [first.device, second.device] };
  const key = authorizedKey(first.request.data.ssh_public_key);
  for (const keys of ["", key]) {
    const plan = removalPlan(registry, first.device.deviceId, keys);
    expect(plan.remaining).toBe("");
    expect(plan.after.devices).toEqual([second.device]);
    expect(keysMatch(plan.after, plan.remaining)).toBe(false);
    const empty = removalPlan(plan.after, second.device.deviceId, plan.remaining);
    expect(empty.after.devices).toHaveLength(0);
    expect(keysMatch(empty.after, "")).toBe(true);
  }
});
