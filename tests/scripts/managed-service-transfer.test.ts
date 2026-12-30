/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：普通用户临时目录运行停用账号的封存和回退，系统身份、程序、登记及 SSH 全部合成。
 */
import {
  chmodSync,
  existsSync,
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
import { beforeEach, describe, expect, onTestFinished, test, vi } from "vitest";
import { localTransferCheck } from "../../scripts/cross-machine/managed-service-transfer-account.ts";
import { transferPins, transferUser } from "../../scripts/cross-machine/managed-service-transfer-policy.ts";
import type * as Policy from "../../scripts/cross-machine/managed-service-transfer-policy.ts";
import type * as Check from "../../scripts/cross-machine/managed-service-transfer-inspect.ts";
import type * as System from "../../scripts/remote/system.ts";
import { digest } from "../../scripts/native/package.ts";

const fx = vi.hoisted(() => ({
  home: "",
  lock: "",
  command: vi.fn<(binary: string, args: readonly string[]) => string>(),
  host: vi.fn(),
  vacant: vi.fn(),
  disabled: vi.fn(),
  staged: vi.fn(),
  local: vi.fn()
}));
vi.mock("../../scripts/cross-machine/managed-service-transfer-policy.ts", async (load) => ({
  ...(await load<typeof Policy>()),
  get transferHome() {
    return fx.home;
  }
}));
vi.mock("../../scripts/remote/system.ts", async (load) => {
  const original = await load<typeof System>();
  return {
    ...original,
    command: fx.command,
    owner: (path: string, dir: boolean, uid: number, gid: number, mode: number) => {
      if (!path || (path !== fx.home && !path.startsWith(fx.home + "/") && path !== fx.lock))
        throw Error("outside temporary directory");
      expect([uid, gid]).toEqual([0, 0]);
      return original.owner(path, dir, process.geteuid?.(), process.getegid?.(), mode);
    }
  };
});
vi.mock("../../scripts/cross-machine/managed-service-transfer-inspect.ts", async (load) => ({
  ...(await load<typeof Check>()),
  get transferLock() {
    return fx.lock;
  },
  inspectTransferHost: fx.host,
  disabledTransfer: fx.disabled,
  transferExpiry: () => "expired",
  vacantTransfer: fx.vacant,
  stagedPublic: fx.staged,
  transferPublic: (path: string, pins: Policy.TransferPins) => {
    const value = readFileSync(path);
    if (digest(value) !== pins.key) throw Error("binding");
    return value;
  }
}));

const bytes = Buffer.from("fixture\r\n");
const pins = transferPins.parse({
  node: "a".repeat(64),
  gate: "b".repeat(64),
  hostKey: "c".repeat(64),
  source: "192.168.0.163",
  key: digest(bytes),
  writer: "d".repeat(64),
  fingerprint: "SHA256:" + "A".repeat(43)
});
const host = { snapshot: { removed: 41 }, policy: "7".repeat(64), control: "fixed", pid: 300 };
const local = () => localTransferCheck(pins, fx.local, vi.fn());
let tag: string | undefined;
const receipt = () => join(fx.home, "disabled.json");
const file = () => join(fx.home, "transfer-164.pub");

describe.skipIf(process.platform !== "linux")("普通用户隔离封存与撤回", () => {
  beforeEach(() => {
    const dir = mkdtempSync(join(tmpdir(), "nm348-t-"));
    onTestFinished(() => {
      rmSync(dir, { force: true, recursive: true });
    });
    fx.home = join(dir, "closed");
    fx.lock = join(dir, "prepare.lock");
    vi.resetAllMocks();
    tag = undefined;
    fx.host.mockReturnValue(host);
    fx.local.mockReturnValue("f".repeat(64));
    fx.staged.mockReturnValue(bytes);
    fx.vacant.mockImplementation(() => {
      if (tag !== undefined) throw Error("occupied");
      return 811;
    });
    fx.disabled.mockImplementation((row: Policy.TransferReceipt) => {
      if (!tag || row.tag !== tag || row.uid !== 811) throw Error("foreign");
    });
    fx.command.mockImplementation((path, argv) => {
      if (path === "/usr/sbin/useradd") {
        if (tag || !existsSync(receipt())) throw Error("already present or no receipt");
        tag = argv[argv.indexOf("--comment") + 1];
      } else if (path === "/usr/sbin/userdel") {
        if (!tag || argv.length !== 1 || argv[0] !== transferUser) throw Error("unsafe");
        tag = undefined;
      } else throw Error("unexpected command");
      return "";
    });
  });
  function prepare() {
    const action = local();
    expect(action.phrase).toBe("PREPARE 164 " + pins.key.slice(0, 8));
    expect(action.finish(action.phrase)).toContain("DISABLED ONLY");
    return local();
  }
  test("CHECK 不建锁不落盘，非当前人工指令拒绝", () => {
    const check = local();
    expect(check.finish("CHECK")).toContain("NO CHANGE");
    for (const bad of [
      "",
      "ENABLE",
      "PREPARE",
      "PREPARE 164",
      "PREPARE 164 ffffffff",
      "ROLLBACK 164 " + pins.key.slice(0, 8)
    ]) {
      expect(() => check.finish(bad)).toThrow();
    }
    expect(fx.command).not.toHaveBeenCalled();
    expect(existsSync(fx.lock) || existsSync(fx.home)).toBe(false);
  });
  test("单次确认仅建立过期、无交互且不创建可写家目录的独占账号，复查不重建，回退仅删除原件", () => {
    const undo = prepare();
    const create = fx.command.mock.calls[0];
    expect(tag).toMatch(/^nm348-[a-f0-9]{24}$/u);
    expect(create?.[0]).toBe("/usr/sbin/useradd");
    expect(create?.[1]).toEqual([
      "--system",
      "--user-group",
      "--uid",
      "811",
      "--no-log-init",
      "--no-create-home",
      "--home-dir",
      fx.home,
      "--shell",
      "/usr/sbin/nologin",
      "--expiredate",
      "1970-01-02",
      "--comment",
      tag,
      transferUser
    ]);
    expect(lstatSync(fx.home).mode & 0o7777).toBe(0o700);
    expect(readdirSync(fx.home).sort()).toEqual(["disabled.json", "transfer-164.pub"]);
    expect(readFileSync(file())).toEqual(bytes);
    for (const path of [receipt(), file()]) expect(lstatSync(path).mode & 0o7777).toBe(0o400);
    expect(undo.finish("CHECK")).toContain("NO CHANGE");
    expect(fx.command).toHaveBeenCalledTimes(1);
    expect(undo.phrase).toBe("ROLLBACK 164 " + pins.key.slice(0, 8));
    expect(undo.finish(undo.phrase)).toContain("ROLLED BACK");
    expect(fx.command.mock.calls[1]?.slice(0, 2)).toEqual(["/usr/sbin/userdel", [transferUser]]);
    expect(existsSync(fx.lock) || existsSync(fx.home)).toBe(false);
    expect(() => undo.finish(undo.phrase)).toThrow();
    expect(fx.command).toHaveBeenCalledTimes(2);
  });
  test.each(["parallel", "identity", "host", "slot", "source", "name", "home"] as const)(
    "确认期间 %s 漂移，拒绝新增账号",
    (change) => {
      const start = local();
      if (change === "parallel") mkdirSync(fx.lock);
      if (change === "identity") fx.local.mockReturnValue("e".repeat(64));
      if (change === "host") fx.host.mockReturnValue({ ...host, pid: 301 });
      if (change === "slot") fx.vacant.mockReturnValue(812);
      if (change === "source")
        fx.staged.mockImplementation(() => {
          throw Error("changed");
        });
      if (change === "name") tag = "another";
      if (change === "home") mkdirSync(fx.home);
      expect(() => start.finish(start.phrase)).toThrow();
      expect(fx.command).not.toHaveBeenCalled();
      expect(existsSync(fx.lock)).toBe(change === "parallel");
    }
  );
  test.each([
    "user",
    "policy",
    "group",
    "socket",
    "link",
    "hardlink",
    "replace",
    "data",
    "extra",
    "mode",
    "missing"
  ] as const)("回退前 %s 不再满足原件约束，保留现场且不删除账号", (change) => {
    const undo = prepare();
    if (change === "user") tag = "changed";
    if (change === "policy") fx.host.mockReturnValue({ ...host, policy: "8".repeat(64) });
    if (change === "group")
      fx.disabled.mockImplementation(() => {
        throw Error("group");
      });
    if (change === "socket") fx.host.mockReturnValue({ ...host, snapshot: { removed: 43 } });
    if (change === "link" || change === "replace" || change === "missing") {
      renameSync(file(), fx.home + ".saved");
      if (change === "link") symlinkSync(fx.home + ".saved", file());
      if (change === "replace") writeFileSync(file(), bytes, { mode: 0o400 });
    }
    if (change === "hardlink") linkSync(file(), fx.home + ".same");
    if (change === "data") {
      chmodSync(receipt(), 0o600);
      writeFileSync(receipt(), "{}");
      chmodSync(receipt(), 0o400);
    }
    if (change === "extra") mkdirSync(join(fx.home, ".ssh"));
    if (change === "mode") chmodSync(fx.home, 0o755);
    expect(() => undo.finish(undo.phrase)).toThrow();
    expect(fx.command).toHaveBeenCalledTimes(1);
    expect(existsSync(receipt())).toBe(true);
  });
  test.each(["create", "read", "delete"] as const)("系统操作 %s 未能确认时不补发、不自动撤销", (when) => {
    if (when === "read")
      fx.disabled.mockImplementationOnce(() => {
        throw Error("no readback");
      });
    const action = when === "delete" ? prepare() : local();
    if (when !== "read")
      fx.command.mockImplementationOnce(() => {
        throw Error("command");
      });
    expect(() => action.finish(action.phrase)).toThrow();
    expect(fx.command).toHaveBeenCalledTimes(when === "delete" ? 2 : 1);
    expect(readFileSync(file())).toEqual(bytes);
    expect(existsSync(receipt())).toBe(true);
    expect(existsSync(fx.lock)).toBe(false);
    if (when === "create") expect(local).toThrow();
  });
});
