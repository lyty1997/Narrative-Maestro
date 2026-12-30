/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：组合封存、建号和真实账号判定，复现 shadow 的系统账号即使指定到期日也读回 never。
 */

import { beforeEach, expect, test, vi } from "vitest";
import type * as Files from "../../scripts/native/files.ts";
import type * as System from "../../scripts/remote/system.ts";
import type * as Host from "../../scripts/cross-machine/managed-service-transfer-inspect.ts";
import { localTransferCheck } from "../../scripts/cross-machine/managed-service-transfer-account.ts";
import { transferHome, transferUser } from "../../scripts/cross-machine/managed-service-transfer-policy.ts";
const h = vi.hoisted(() => ({
  image: "a".repeat(64),
  hasSeal: false,
  sealOk: true,
  account: false,
  uid: 987,
  locked: true,
  extra: false,
  busy: false,
  active: false,
  cell: "never",
  write: "ok",
  whenRead: vi.fn(),
  history: [] as string[],
  tag: "nm348-" + "a".repeat(24),
  alias: false,
  hit: 0
}));

vi.mock("../../scripts/native/files.ts", async (load) => ({
  ...(await load<typeof Files>()),
  inspect: (path: string) => {
    if (path === "/run/user/987") return h.active ? {} : undefined;
    if (path === transferHome) return h.hasSeal ? {} : undefined;
    if (path === "/run/nm348-transfer-prepare.lock") return undefined;
    throw Error("unknown path");
  }
}));
vi.mock("../../scripts/cross-machine/managed-service-transfer-store.ts", () => {
  const saved = { binding: { uid: 987, tag: "nm348-" + "a".repeat(24) } };
  return {
    exclusively: (run: () => void) => {
      run();
    },
    readTransfer: (plan: { image: string }) => {
      if (!h.hasSeal) return;
      if (plan.image !== "a".repeat(64)) throw Error("image");
      return saved;
    },
    sameTransfer: (_: unknown, r: unknown) => {
      if (!h.hasSeal || !h.sealOk || r !== saved) throw Error("changed");
    },
    sealTransfer: () => {
      if (h.hasSeal) throw Error("already sealed");
      h.hasSeal = true;
      return saved;
    },
    retireTransfer: () => {
      throw Error("no removal");
    }
  };
});
vi.mock("../../scripts/cross-machine/managed-service-transfer-inspect.ts", async (load) => ({
  ...(await load<typeof Host>()),
  inspectTransferHost: () => ({ policy: "p", pid: 111 }),
  stagedPublic: () => Buffer.from("fixture"),
  vacantTransfer: () => 987
}));
vi.mock("../../scripts/remote/system.ts", async (load) => ({
  ...(await load<typeof System>()),
  rootText: (path: string) => {
    if (!["/etc/subuid", "/etc/subgid"].includes(path)) throw Error("source");
    return "";
  },
  serviceUser: (name: string) => {
    expect(name).toBe(transferUser);
    return { uid: h.uid, gid: h.uid };
  },
  unusedLogin: (_: unknown, uid: number) => {
    if (h.busy || h.uid !== uid) throw Error("busy");
  },
  command: (tool: string, argv: string[]) => {
    if (tool === "/usr/sbin/useradd") {
      if (h.account || !h.hasSeal) throw Error("no creation");
      expect(argv).toContain("--system");
      h.account = true;
      h.history.push("useradd");
      return "";
    }
    if (!h.account) throw Error("no account");
    if (tool === "/usr/bin/getent") {
      if (![transferUser, "987"].includes(argv[1] ?? "")) throw Error("target");
      if (argv[0] === "group") return transferUser + ":x:987:";
      if (argv[0] !== "passwd") throw Error("table");
      return [
        transferUser,
        "x",
        h.uid,
        987,
        h.alias && argv[1] === "987" ? "foreign" : h.tag,
        transferHome,
        "/usr/sbin/nologin"
      ].join(":");
    }
    if (tool === "/usr/bin/id") return h.extra ? "987 988" : "987";
    if (tool === "/usr/bin/passwd")
      return transferUser + (h.locked ? " L " : " P ") + "12/30/2026 -1 -1 -1 -1";
    if (tool === "/usr/bin/chage" && argv[0] === "-l") {
      expect(argv).toEqual(["-l", transferUser]);
      h.hit++;
      h.whenRead(h.hit);
      return "Password expires\t: never\nAccount expires\t\t\t\t\t\t: " + h.cell + "\nMinimum : -1";
    }
    if (tool === "/usr/bin/chage") {
      expect(argv).toEqual(["--expiredate", "1", transferUser]);
      h.history.push("expire");
      if (h.write === "fail") throw Error("failed");
      if (h.write !== "no-effect") h.cell = "Jan 02, 1970";
      if (h.write === "unknown") throw Error("unknown");
      return "";
    }
    throw Error("unexpected call");
  }
}));
const pins = {
  gate: "1".repeat(64),
  hostKey: "2".repeat(64),
  node: "3".repeat(64),
  source: "192.168.0.163",
  key: "4".repeat(64),
  writer: "5".repeat(64),
  fingerprint: "SHA256:" + "A".repeat(43)
};
const check = () =>
  localTransferCheck(
    pins,
    () => h.image,
    () => undefined
  );
function prepare() {
  const action = check();
  return action.finish("PREPARE 164 44444444");
}
beforeEach(() => {
  Object.assign(h, {
    image: "a".repeat(64),
    hasSeal: false,
    sealOk: true,
    account: false,
    uid: 987,
    locked: true,
    extra: false,
    busy: false,
    active: false,
    cell: "never",
    write: "ok",
    tag: "nm348-" + "a".repeat(24),
    alias: false,
    hit: 0
  });
  h.whenRead.mockReset();
  h.history.length = 0;
});

test("系统账号新建读回 never，核实原件后仅设置一次到期日，原号 CHECK 不写入", () => {
  expect(prepare()).toContain("DISABLED ONLY");
  expect(h.history).toEqual(["useradd", "expire"]);
  expect(h.cell).toEqual("Jan 02, 1970");
  expect(check().finish("CHECK")).toContain("NO CHANGE");
  expect(h.history).toEqual(["useradd", "expire"]);
});
test("工具已正确设置目标到期日，不重复设置", () => {
  h.cell = "1970-01-02";
  expect(prepare()).toContain("DISABLED ONLY");
  expect(h.history).toEqual(["useradd"]);
});
test("旧封存件缺少到期日只读失败，不重建不改绑，现场单独纠正后原程序复查", () => {
  h.hasSeal = h.account = true;
  expect(check).toThrow();
  h.cell = "Jan 02, 1970";
  expect(check().finish("CHECK")).toContain("NO CHANGE");
  h.image = "b".repeat(64);
  expect(check).toThrow();
  expect(h.history).toEqual([]);
});
test.each([
  "uid",
  "group",
  "tag",
  "alias",
  "lock",
  "running",
  "dir",
  "seal",
  "date",
  "duplicate",
  "image"
] as const)("新建时 %s 不符，保留现场，禁止写到期字段", (bad) => {
  if (bad === "uid") h.uid = 988;
  if (bad === "group") h.extra = true;
  if (bad === "tag") h.tag = "foreign";
  if (bad === "alias") h.alias = true;
  if (bad === "lock") h.locked = false;
  if (bad === "running") h.busy = true;
  if (bad === "dir") h.active = true;
  if (bad === "date") h.cell = "Jan 03, 1970";
  if (bad === "duplicate") h.cell = "never\nAccount expires : never";
  if (bad === "seal")
    h.whenRead.mockImplementation(() => {
      h.sealOk = false;
    });
  if (bad === "image")
    h.whenRead.mockImplementation(() => {
      h.image = "b".repeat(64);
    });
  expect(prepare).toThrow();
  expect(h.history).toEqual(["useradd"]);
  expect(h.hasSeal && h.account).toBe(true);
});
test.each(["tag", "image", "lock", "active", "seal", "unexpected-date"] as const)(
  "第二次确认 %s 漂移时禁止修改",
  (field) => {
    h.whenRead.mockImplementation((n: number) => {
      if (n === 1 && field === "tag") h.tag = "different";
      if (n === 1 && field === "lock") h.locked = false;
      if (n === 1 && field === "active") h.active = true;
      if (n === 2 && field === "seal") h.sealOk = false;
      if (n === 2 && field === "image") h.image = "d".repeat(64);
      if (n === 2 && field === "unexpected-date") h.cell = "Jan 02, 1970";
    });
    expect(prepare).toThrow();
    expect(h.history).toEqual(["useradd"]);
    expect(h.hasSeal && h.account).toBe(true);
  }
);
test.each(["fail", "no-effect", "unknown"])("设置到期日 %s，不能盲重试、回删或认定完成", (mode) => {
  h.write = mode;
  expect(prepare).toThrow();
  expect(h.history).toEqual(["useradd", "expire"]);
  expect(h.hasSeal && h.account).toBe(true);
  if (mode === "unknown") expect(check().finish("CHECK")).toContain("NO CHANGE");
  else expect(check).toThrow();
  expect(h.history).toEqual(["useradd", "expire"]);
});
