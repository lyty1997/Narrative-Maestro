/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：按 UTF-8 原件和独立序列化结果对照两台登记、逐台移除与历史封存的容量边界。
 */
import { describe, it, expect } from "vitest";
import type { SshDevice } from "@narrative-maestro/shared";
import { sshFingerprint } from "../../packages/core/src/services/cli-device.ts";
import { digest } from "../../scripts/native/package.ts";
import { writerInstance } from "../../scripts/cross-machine/dedicated.ts";
import {
  checkWriterLimits,
  writerCapacity,
  writerPlan
} from "../../scripts/cross-machine/managed-writer-capacity.ts";
import { authorizedKey } from "../../scripts/remote/restrictions.ts";

const run = "1".repeat(24);
const site = { registry: { transportUid: 1004, devices: [] }, keys: "", history: undefined };
const limits = { registry: 1048576, keys: 1048576, archive: 2097152, rows: 8192 };
const when = "2026-12-01T10:12:34.000012Z";
const key = (ch: string) => "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIA" + ch.repeat(42);

function device(ch: string, number: number, padding = ""): SshDevice {
  const uuid = (n: number) => "01957822-8456-7000-8000-" + n.toString().padStart(12, "0");
  const deviceId = uuid(number);
  const request_id = uuid(number + 20);
  const entries = (["codex", "antigravity", "claude_code", "external_agent"] as const).map(
    (assistant, i) => ({ assistant, entryId: uuid(number * 100 + i) })
  );
  const pad = (text: string) => text + (padding ? padding.repeat(32768 - Buffer.byteLength(text)) : "");
  const request = pad(
    JSON.stringify(
      {
        v: 2,
        request_id,
        ssh_public_key: key(ch),
        device_name: '仅测 · "甲" \\',
        entries: entries.map((e) => ({ assistant: e.assistant, entry_id: e.entryId }))
      },
      null,
      2
    ) + "\r\n"
  );
  const answer = pad(
    JSON.stringify({
      v: 2,
      device_id: deviceId,
      request_id,
      request_sha256: digest(request),
      host: "192.0.2.1",
      port: 22,
      account: "nm-writer",
      host_key: key("C"),
      writer_name: "合成"
    }) + "\n"
  );
  return { deviceId, entries, fingerprint: sshFingerprint(key(ch)), enrollment: { request, answer } };
}

describe("受管写作机登记与归档容量", () => {
  it.each([
    [2300, 2288, 100000, 838860],
    [2300, 2288, 1000000, 838861],
    [3135, 3124, 10000, 1048576],
    [3135, 3124, 100000, 1048577]
  ] as const)(
    "混合历史 %i 行、%i 份原申请，UID %i 的登记上界为 %i 字节",
    (count, full, transportUid, peak) => {
      const uuid = (n: number) => "01953a00-0000-7051-8800-" + String(n).padStart(12, "0");
      const rows = Array.from({ length: count }, (_, i) => ({
        deviceId: uuid(i),
        fingerprint: "SHA256:" + i.toString(16).padStart(42, "A") + "A",
        created: when,
        disabled: when
      }));
      const body = { machine: writerInstance, run: "a".repeat(24), rows };
      const history = { ...body, sha256: digest(JSON.stringify(body)) };
      const removed = rows.map(({ deviceId, fingerprint }, i) => ({
        deviceId,
        fingerprint,
        ...(i < full ? { request: { id: uuid(i + 30000), sha256: digest(deviceId) } } : {})
      }));
      const original = { registry: { transportUid, devices: [], removed }, history, keys: "" };
      const before = digest(JSON.stringify(original));
      const check = () => writerCapacity(original, run);
      if (peak > limits.registry) expect(check).toThrow();
      else {
        const result = check();
        expect(result.sizes.registry).toBe(peak);
        expect(result.warnings).toEqual(peak >= 838861 ? ["registry"] : []);
      }
      expect(digest(JSON.stringify(original))).toBe(before);
    }
  );

  it.each([false, true])("两台最大原件按登记与逐次移除顺序核对每次替换，反序 %s", (reverse) => {
    const first = device("A", 1, "\t");
    const second = device("B", 2, "\r");
    const order = reverse ? [second, first] : [first, second];
    const plan = writerPlan(site, run, order);
    const config = (devices: SshDevice[], removed?: object[]) =>
      Buffer.byteLength(JSON.stringify({ transportUid: 1004, devices, removed }) + "\n");
    const keys = [key("A"), key("B")].map(
      (s) => 'restrict,command="/usr/local/lib/narrative-maestro/maestro-gate" ' + s + "\n"
    );
    if (reverse) keys.reverse();
    const retired = order.map((d, i) => {
      if (!d.enrollment) throw Error("missing request");
      return {
        deviceId: d.deviceId,
        fingerprint: d.fingerprint,
        request: {
          id: "01957822-8456-7000-8000-0000000000" + String(reverse ? 22 - i : 21 + i),
          sha256: digest(d.enrollment.request)
        }
      };
    });
    expect(plan.admissions).toEqual([
      { registry: config(order.slice(0, 1)), keys: Buffer.byteLength(keys.slice(0, 1).join("")) },
      { registry: config(order), keys: Buffer.byteLength(keys.join("")) }
    ]);
    expect(plan.removals).toEqual([
      {
        registry: config(order.slice(1), retired.slice(0, 1)),
        keys: Buffer.byteLength(keys.slice(1).join(""))
      },
      { registry: config([], retired), keys: 0 }
    ]);
    for (const added of [[], order.slice(0, 1)]) {
      const reserved = writerPlan(site, run, added);
      for (const step of ["admissions", "removals"] as const) {
        for (const [index, actual] of plan[step].entries()) {
          expect(reserved[step][index]?.registry).toBeGreaterThanOrEqual(actual.registry);
          expect(reserved[step][index]?.keys).toBe(actual.keys);
        }
      }
    }
  });

  it.each(["registry", "keys", "archive", "rows"] as const)(
    "独立核对 %s 的八成预警、恰好容纳和超出一单位",
    (name) => {
      const warning = Math.ceil(limits[name] * 0.8);
      const sizes = { registry: 0, keys: 0, archive: 0, rows: 0 };
      const checked = (n: number) => checkWriterLimits({ ...sizes, [name]: n });
      expect(checked(warning - 1).warnings).toEqual([]);
      expect(checked(warning).warnings).toEqual([name]);
      expect(checked(limits[name]).warnings).toEqual([name]);
      for (const n of [limits[name] + 1, -1, 0.2, Infinity, NaN]) expect(() => checked(n)).toThrow();
    }
  );
  it("逐台代入带换行和非 ASCII 的真实申请，登记、退役与归档均按字节而非字符预留", () => {
    const a = device("A", 1),
      b = device("B", 2);
    const before = writerCapacity(site, run);
    const half = writerCapacity(site, run, [a]);
    const full = writerCapacity(site, run, [a, b]);
    const rows = [a, b].map(({ deviceId, fingerprint }) => ({
      deviceId,
      fingerprint,
      created: when,
      disabled: when
    }));
    const registry = JSON.stringify({ ...site.registry, devices: [a, b] }) + "\n";
    const archive = JSON.stringify({ machine: writerInstance, run, rows, sha256: "0".repeat(64) });
    expect(full.sizes).toEqual({
      registry: Buffer.byteLength(registry),
      keys: Buffer.byteLength(authorizedKey(key("A")) + authorizedKey(key("B"))),
      archive: Buffer.byteLength(archive),
      rows: 2
    });
    expect(full.sizes.registry).toBeGreaterThan(registry.length);
    expect(before.sizes.registry).toBeGreaterThan(half.sizes.registry);
    expect(half.sizes.registry).toBeGreaterThan(full.sizes.registry);
    expect(before.sizes.archive).toBe(full.sizes.archive);
    expect(before.sizes.keys).toBe(full.sizes.keys);
  });
  it("有登记、公钥或缺少历史时拒绝开轮，重复、不完整或归属不清的登记不能凑满两台", () => {
    const a = device("A", 1),
      b = device("B", 2);
    const removed = [{ deviceId: a.deviceId, fingerprint: a.fingerprint }];
    expect(() => writerCapacity({ ...site, registry: { ...site.registry, removed } }, run)).toThrow();
    expect(() => writerCapacity({ ...site, keys: authorizedKey(key("A")) }, run)).toThrow();
    expect(() => writerCapacity({ ...site, registry: { ...site.registry, devices: [a] } }, run)).toThrow();
    for (const candidates of [
      [a, a],
      [a, b, a],
      [{ ...a, entries: a.entries.slice(0, 1) }],
      [{ ...a, fingerprint: b.fingerprint }]
    ]) {
      expect(() => writerCapacity(site, run, candidates)).toThrow();
    }
  });
  it("历史对应且原文件可读时仍须为新增登记及后续移除留出峰值容量", () => {
    const rows = Array.from({ length: 3750 }, (_, i) => ({
      deviceId: "01957822-8456-7000-8000-" + i.toString().padStart(12, "0"),
      fingerprint: "SHA256:" + i.toString().padStart(42, "A") + "A",
      created: when,
      disabled: when
    }));
    const body = { machine: writerInstance, run: "2".repeat(24), rows };
    const history = { ...body, sha256: digest(JSON.stringify(body)) };
    const registry = {
      ...site.registry,
      removed: rows.map(({ deviceId, fingerprint }) => ({
        deviceId,
        fingerprint,
        request: { id: deviceId, sha256: digest(deviceId) }
      }))
    };
    expect(Buffer.byteLength(JSON.stringify(registry)) + 1).toBeLessThan(limits.registry);
    expect(Buffer.byteLength(JSON.stringify(history))).toBeLessThan(limits.archive);
    expect(() => writerCapacity({ registry, history, keys: "" }, run)).toThrow("隔离测试断言未满足");
    expect(
      writerCapacity({ registry, history, keys: "" }, run, [device("A", 5000), device("B", 5001)]).warnings
    ).toContain("registry");
  });
});
