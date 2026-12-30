/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在普通账号私有临时目录检查回执身份不会开启服务、自动换钥或接管损坏现场。
 */
import { createPublicKey } from "node:crypto";
import {
  chmodSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, onTestFinished, test, vi } from "vitest";
import { digest } from "../../scripts/native/package.ts";
import { writerInstance } from "../../scripts/cross-machine/dedicated.ts";
import {
  preparedWriterIdentity,
  prepareWriterIdentity
} from "../../scripts/cross-machine/managed-linux-identity.ts";
import { idleInventory, confirmSnapshot } from "../../scripts/cross-machine/managed-linux-inspect.ts";

function temp() {
  const parent = mkdtempSync(join(tmpdir(), "nm-identity-"));
  onTestFinished(() => {
    rmSync(parent, { recursive: true, force: true });
  });
  const root = join(parent, "nm348-writer");
  const dir = join(root, "private"),
    secret = join(dir, "writer.pk8"),
    pub = join(root, "writer.pub");
  const check = vi.fn(() => undefined);
  const read = () => preparedWriterIdentity(parent);
  const create = () => prepareWriterIdentity(parent, check);
  return { parent, root, dir, secret, pub, check, read, create };
}

const mode = (path: string) => lstatSync(path).mode & 0o7777;
describe.runIf(process.platform === "linux")("仅准备本地回执身份", () => {
  test("独占创建一次，公开文件为可导入的 Ed25519 SPKI，核对和重试不改变身份", () => {
    const t = temp();
    expect(t.read()).toBeUndefined();
    expect(readdirSync(t.parent)).toEqual([]);
    const hash = t.create();
    expect(t.check).toHaveBeenCalledTimes(2);
    expect(readdirSync(t.root).sort()).toEqual(["private", "writer.pub"]);
    expect(readdirSync(t.dir)).toEqual(["writer.pk8"]);
    expect([t.root, t.dir, t.secret, t.pub].map(mode)).toEqual([0o711, 0o700, 0o400, 0o444]);
    const data = readFileSync(t.pub, "ascii");
    expect(/^[A-Za-z0-9_-]{59}\n$/u.test(data)).toBe(true);
    const key = createPublicKey({ key: Buffer.from(data.trim(), "base64url"), type: "spki", format: "der" });
    expect(key.asymmetricKeyType).toBe("ed25519");
    expect(digest(data)).toBe(hash);
    const prior = lstatSync(t.secret);
    expect(t.read()).toBe(hash);
    expect(t.create).toThrow();
    expect(t.read()).toBe(hash);
    expect(lstatSync(t.secret).ino).toBe(prior.ino);
    expect(lstatSync(t.secret).ctimeMs).toBe(prior.ctimeMs);
    expect(temp().create()).not.toBe(hash);
  });
  test("首次核对未过没有副作用，发布前现场改变则保留私有目录且不补签", () => {
    const t = temp();
    t.check.mockImplementationOnce(() => {
      throw Error("busy");
    });
    expect(t.create).toThrow("busy");
    expect(readdirSync(t.parent)).toEqual([]);
    t.check
      .mockImplementationOnce(() => undefined)
      .mockImplementationOnce(() => {
        throw Error("changed");
      });
    expect(t.create).toThrow("changed");
    expect(mode(t.root)).toBe(0o700);
    const prior = lstatSync(t.secret);
    expect(t.read).toThrow();
    expect(t.create).toThrow();
    expect(lstatSync(t.secret).ino).toBe(prior.ino);
  });
  test("预先存在的空目录、链接或可写父目录一律拒绝，不进入对应目标", () => {
    const t = temp(),
      other = temp();
    symlinkSync(other.parent, t.root);
    expect(t.create).toThrow();
    expect(readdirSync(other.parent)).toEqual([]);
    rmSync(t.root);
    chmodSync(t.parent, 0o770);
    expect(t.create).toThrow();
    chmodSync(t.parent, 0o700);
    mkdirSync(t.root, { mode: 0o711 });
    expect(t.create).toThrow();
    expect(readdirSync(t.root)).toEqual([]);
  });
  test.each(["missing", "public", "extra", "mode", "alias", "bytes"] as const)(
    "拒绝异常原件 %s，原位置不得自动生成另一份",
    (kind) => {
      const t = temp();
      t.create();
      if (kind === "missing") rmSync(t.secret);
      if (kind === "mode") chmodSync(t.secret, 0o440);
      if (kind === "public") {
        const swap = temp();
        swap.create();
        renameSync(swap.pub, t.pub);
      }
      if (kind === "extra") writeFileSync(join(t.root, "policy.json"), "{}");
      if (kind === "alias") linkSync(t.secret, join(t.parent, "alias"));
      if (kind === "bytes") {
        renameSync(t.secret, join(t.parent, "original"));
        writeFileSync(t.secret, "invalid", { mode: 0o400 });
      }
      const before = readdirSync(t.dir);
      expect(t.read).toThrow();
      expect(t.create).toThrow();
      expect(readdirSync(t.dir)).toEqual(before);
    }
  );
});

test("原登记组件可以在位，准备期间组件、禁用历史或容量改变须重新核实", () => {
  const site = { registry: { transportUid: 1004, devices: [] }, keys: "", history: undefined };
  const first = idleInventory(site, true);
  expect(first.removed).toBe(0);
  confirmSnapshot(first, idleInventory(site, true));
  const later = idleInventory(site, false);
  expect(() => {
    confirmSnapshot(first, later);
  }).toThrow();
  const deviceId = "01957822-8456-7000-8000-000000000010";
  const fingerprint = "SHA256:" + "A".repeat(43);
  const reference = { deviceId, fingerprint };
  const stamp = "2026-01-01T00:00:00.000000Z";
  const body = {
    machine: writerInstance,
    run: "0".repeat(24),
    rows: [{ ...reference, created: stamp, disabled: stamp }]
  };
  const history = { ...body, sha256: digest(JSON.stringify(body)) };
  const registry = {
    ...site.registry,
    removed: [{ ...reference, request: { id: deviceId, sha256: digest(deviceId) } }]
  };
  expect(() => idleInventory({ ...site, registry }, true)).toThrow();
  const stable = idleInventory({ registry, keys: "", history }, true);
  expect(stable.removed).toBe(1);
  expect(() => {
    confirmSnapshot(first, stable);
  }).toThrow();
  expect(() => idleInventory({ ...site, keys: "unexpected" }, false)).toThrow();
});
