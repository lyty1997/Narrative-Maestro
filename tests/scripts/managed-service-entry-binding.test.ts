/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在内存中模拟同一账号停用、受限接收和退回的三份现场。只调正式核验，不执行系统程序。
 */

import { createHash } from "node:crypto";
import type * as Fs from "node:fs";
import { join, posix } from "node:path";
import { beforeEach, expect, test, vi } from "vitest";
import type * as Native from "../../scripts/native/files.ts";
import type * as Commands from "../../scripts/remote/system.ts";
import type * as Transfers from "../../scripts/cross-machine/managed-service-transfer-inspect.ts";
import { writerInstance } from "../../scripts/cross-machine/dedicated.ts";
import { inspectEntry, matchEntry } from "../../scripts/cross-machine/managed-service-entry-binding.ts";
import { entryProgram, entrySocket } from "../../scripts/cross-machine/managed-service-entry-policy.ts";
import {
  transferReceipt,
  transferHome,
  transferUser
} from "../../scripts/cross-machine/managed-service-transfer-policy.ts";

const state = vi.hoisted(() => ({
  active: false,
  userBusy: false,
  socket: false,
  wrong: "",
  stamp: 1,
  line: "",
  extra: false,
  source: Buffer.alloc(0),
  policy: "",
  prepare: "",
  entry: "",
  pub: Buffer.alloc(0)
}));
vi.mock("node:fs", async (load) => {
  const fs = await load<typeof Fs>();
  return {
    ...fs,
    lstatSync(path: string, opts?: Fs.StatOptions) {
      if (
        ![
          "/var/lib/nm348-transfer",
          "/usr/local/bin/nm348-transfer",
          "/usr/local/sbin/nm348-transfer-prepare"
        ].includes(path)
      )
        return fs.lstatSync(path, opts);
      return { ino: 101n, dev: 7n, ctimeNs: BigInt(state.stamp), size: 300n };
    },
    readdirSync(path: string) {
      if (path === "/var/lib/nm348-transfer")
        return ["disabled.json", "transfer-164.pub", ...(state.active ? [".ssh"] : [])];
      if (path === "/var/lib/nm348-transfer/.ssh")
        return state.extra ? ["authorized_keys", "authorized_keys2"] : ["authorized_keys"];
      throw Error("unregistered path");
    }
  };
});
vi.mock("../../scripts/native/files.ts", async (load) => ({
  ...(await load<typeof Native>()),
  fileHash: (path: string) => (path === entryProgram ? state.entry : state.prepare),
  inspect: (path: string) => {
    if (path === entrySocket) return state.socket || undefined;
    if (path === "/run/nm348-transfer-prepare.lock") return undefined;
    if (path === transferHome) return true;
    throw Error("outside");
  },
  checkedBytes: (path: string) => {
    // 入口先按 Linux 固定路径读原件，停用时封存模块还会按本机分隔符复核同一文件。
    if (path !== posix.join(transferHome, "disabled.json") && path !== join(transferHome, "disabled.json"))
      throw Error("not seal");
    return state.source;
  }
}));
vi.mock("../../scripts/cross-machine/managed-service-transfer-inspect.ts", async (load) => ({
  ...(await load<typeof Transfers>()),
  transferPublic: () => state.pub,
  disabledTransfer: () => {
    if (state.active) throw Error("active");
  }
}));
vi.mock("../../scripts/remote/system.ts", async (load) => ({
  ...(await load<typeof Commands>()),
  serviceUser: () => ({ uid: 923, gid: 923 }),
  unusedLogin: () => {
    if (state.userBusy) throw Error("busy");
  },
  rootText: (path: string, gid: number, mode: number) => {
    if (path === transferHome + "/.ssh/authorized_keys") {
      expect([gid, mode]).toEqual([923, 0o440]);
      return state.line;
    }
    if (path === "/etc/subuid" || path === "/etc/subgid") return "";
    throw Error("unexpected file");
  },
  owner: (path: string, _dir: boolean, uid: number, gid: number, mode: number) => {
    if (path === transferHome) {
      const expected = state.active ? [0, 923, 0o710] : [0, 0, 0o700];
      if ([uid, gid, mode].some((v, i) => v !== expected[i])) throw Error("mode");
    }
    return { dev: 7, ino: 101, ctimeMs: 22 };
  },
  command: (bin: string, args: string[]) => {
    if (bin === "/usr/sbin/sshd") {
      expect(args.slice(0, 2)).toEqual(["-T", "-C"]);
      return state.policy;
    }
    if (state.wrong === bin) return "other";
    switch (bin) {
      case "/usr/bin/id":
        return "923";
      case "/usr/bin/passwd":
        return transferUser + " L 12/30/2026 -1 -1 -1 -1";
      case "/usr/bin/chage":
        return "Account expires : never";
      case "/usr/bin/getent":
        return args[0] === "group"
          ? transferUser + ":x:923:"
          : [transferUser, "x", 923, 923, "nm348-" + "1".repeat(24), transferHome, entryProgram].join(":");
      default:
        throw Error("unexpected");
    }
  }
}));

const text = [
  "strictmodes yes",
  "usepam yes",
  "pubkeyauthentication yes",
  "hostbasedauthentication no",
  "kbdinteractiveauthentication no",
  "permitemptypasswords no",
  "permituserenvironment no",
  "permittunnel no",
  "trustedusercakeys none",
  "authorizedkeyscommand none",
  "authorizedprincipalscommand none",
  "authorizedprincipalsfile none",
  "forcecommand none",
  "chrootdirectory none",
  "authenticationmethods any",
  "passwordauthentication no",
  "pubkeyacceptedalgorithms ssh-ed25519",
  "authorizedkeysfile .ssh/authorized_keys"
].join("\n");
const digest = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
const raw = Buffer.concat([
  Buffer.from("0000000b7373682d6564323535313900000020", "hex"),
  Buffer.alloc(32, 6)
]);
const pub = Buffer.from("ssh-ed25519 " + raw.toString("base64") + " nm348-transfer-164\r\n");
const pins = {
  node: "1".repeat(64),
  gate: "2".repeat(64),
  hostKey: "3".repeat(64),
  writer: "4".repeat(64),
  source: "192.168.0.163",
  key: digest(pub),
  fingerprint: "SHA256:" + createHash("sha256").update(raw).digest("base64").slice(0, -1)
};
const expected = { pins, uid: 923, port: 22, prepare: "7".repeat(64), entry: "8".repeat(64) };
const original = transferReceipt.parse({
  ...pinsSubset(),
  instance: writerInstance,
  account: transferUser,
  uid: 923,
  tag: "nm348-" + "1".repeat(24),
  policy: digest(text),
  image: expected.prepare,
  inode: "101",
  volume: "7"
});
function pinsSubset() {
  const { writer, source, key, fingerprint } = pins;
  return { writer, source, key, fingerprint };
}
const source = Buffer.from(JSON.stringify(original) + "\n");
const claim = matchEntry(source, expected, digest(text), pub, { dev: 7n, ino: 101n });
beforeEach(() => {
  Object.assign(state, {
    active: false,
    userBusy: false,
    socket: false,
    wrong: "",
    stamp: 1,
    line: claim.line,
    extra: false,
    source,
    policy: text,
    prepare: expected.prepare,
    entry: expected.entry,
    pub
  });
});

test("同一旧封存和授权摘要可复核停用、受限接收及回退读回，禁止把未启用当作服务", () => {
  const before = inspectEntry(expected, "disabled").binding();
  expect(() => inspectEntry(expected, "active")).toThrow();
  state.active = true;
  const live = inspectEntry(expected, "active");
  expect(live.scope().uid).toBe(923);
  expect(live.binding()).toBe(before);
  expect(() => inspectEntry(expected, "disabled")).toThrow();
  state.socket = true;
  expect(() => {
    live.quiet(before);
  }).toThrow();
  state.socket = false;
  state.userBusy = true;
  expect(() => {
    live.quiet(before);
  }).toThrow();
  state.userBusy = false;
  expect(() => {
    live.quiet(before);
  }).not.toThrow();
  state.active = false;
  expect(live.binding).toThrow();
  const after = inspectEntry(expected, "disabled");
  expect(after.binding()).toBe(before);
  after.quiet(before);
  expect(() => {
    after.quiet("a".repeat(64));
  }).toThrow();
});
test.each(["/usr/bin/getent", "/usr/bin/id", "/usr/bin/passwd", "/usr/bin/chage"])(
  "账号来源 %s 有变化则拒绝服务",
  (wrong) => {
    state.active = true;
    const live = inspectEntry(expected, "active");
    state.wrong = wrong;
    expect(live.scope).toThrow();
  }
);
test.each([
  "stamp",
  "second-key",
  "changed-line",
  "source",
  "policy",
  "home",
  "old-program",
  "replacement",
  "public"
] as const)("旧封存或固定入口出现 %s 不能继续或作为可回退原件", (change) => {
  state.active = true;
  const live = inspectEntry(expected, "active");
  if (change === "stamp") state.stamp++;
  if (change === "second-key") state.extra = true;
  if (change === "changed-line") state.line = claim.line.replace("/32", "/24");
  if (change === "source") state.source = Buffer.concat([source, Buffer.from(" ")]);
  if (change === "policy") state.policy = text.replace("strictmodes yes", "strictmodes no");
  if (change === "home") state.source = Buffer.from(JSON.stringify({ ...original, inode: "102" }) + "\n");
  if (change === "old-program") state.prepare = "d".repeat(64);
  if (change === "replacement") state.entry = "a".repeat(64);
  if (change === "public") state.pub = Buffer.from("changed");
  expect(() => {
    live.quiet(claim.binding);
  }).toThrow();
  if (change === "old-program" || change === "replacement") {
    // 即使夹具保留了全部旧 inode 见证，重新准入和撤回仍须各自核验字节。
    expect(() => inspectEntry(expected, "active")).toThrow();
    state.stamp++;
  }
  expect(live.binding).toThrow();
});
