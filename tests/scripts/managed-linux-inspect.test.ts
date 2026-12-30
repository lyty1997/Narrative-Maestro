/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：仅用内存中的专机现场验证本机准备检查，保持产品登记、运行服务和系统权限不动。
 */
import type * as Os from "node:os";
import { beforeEach, expect, test, vi } from "vitest";
import { CLI_SOCKET } from "@narrative-maestro/shared";
import { pairingSocket } from "../../packages/core/src/pairing/channel.ts";
import { writerAddress, writerInstance } from "../../scripts/cross-machine/dedicated.ts";
import { digest } from "../../scripts/native/package.ts";
import type * as Files from "../../scripts/native/files.ts";
import type * as Registration from "../../scripts/remote/installation.ts";
import type * as System from "../../scripts/remote/system.ts";
import { confirmSnapshot, preparationSnapshot } from "../../scripts/cross-machine/managed-linux-inspect.ts";

const probe = vi.hoisted(() => ({
  command: vi.fn<(path: string, args: string[]) => string>(),
  installation: vi.fn(),
  ip: vi.fn(),
  text: vi.fn(),
  owner: vi.fn(),
  hash: vi.fn(),
  inspect: vi.fn(),
  prep: vi.fn()
}));
vi.mock("node:os", async (load) => ({ ...(await load<typeof Os>()), networkInterfaces: probe.ip }));
vi.mock("../../scripts/remote/system.ts", async (load) => ({
  ...(await load<typeof System>()),
  command: probe.command,
  owner: probe.owner,
  rootText: probe.text,
  serviceUser: probe.prep
}));
vi.mock("../../scripts/native/files.ts", async (load) => ({
  ...(await load<typeof Files>()),
  inspect: probe.inspect,
  fileHash: probe.hash,
  checkedBytes: () => {
    throw Error("unexpected read");
  }
}));
vi.mock("../../scripts/remote/installation.ts", async (load) => ({
  ...(await load<typeof Registration>()),
  installation: probe.installation
}));

const config = { node: digest("node"), gate: digest("gate"), hostKey: digest("host") };
const registration = {
  listener: { hostKey: "host" },
  service: {
    uid: 1001,
    gid: 1001,
    dir: "/home/nm-lab-writer",
    name: "nm-lab-writer",
    shell: "/usr/sbin/nologin"
  },
  login: { uid: 1002, gid: 1002 },
  registry: { transportUid: 1002, devices: [] }
};
function command(file: string, args: string[]) {
  const line = [file, ...args].join(" ");
  switch (line) {
    case "/usr/bin/loginctl show-user lyty -p Linger --value":
      return "yes";
    case "/usr/bin/id -G nm-lab-writer":
      return "1001";
    case "/usr/bin/ss -H -ltn sport = :43627":
      return "";
    default:
      throw Error("unexpected command");
  }
}
const valid = { uid: 0, gid: 1001, isSocket: () => true, mode: 0o140660 };
beforeEach(() => {
  vi.resetAllMocks();
  probe.ip.mockReturnValue({ nic: [{ family: "IPv4", internal: false, address: writerAddress }] });
  probe.prep.mockReturnValue({ name: "lyty", uid: 1000, gid: 1000, dir: "/home/lyty" });
  probe.text.mockImplementation((file: string) => {
    if (file === "/etc/machine-id") return writerInstance.replaceAll("-", "") + "\n";
    if (file === "/etc/narrative-maestro/authorized_keys") return "";
    throw Error("unexpected file");
  });
  probe.command.mockImplementation(command);
  probe.hash.mockReturnValue(config.node);
  probe.installation.mockReturnValue(registration);
});

test("既有本机登记套接字可保持在位，检查只能观测，不调用登记或注销", () => {
  const stages: string[] = [];
  const check = () =>
    preparationSnapshot(config, (stage) => {
      stages.push(stage);
    });
  expect(check().registrar).toBe(false);
  expect(stages).toEqual(["INSTANCE", "LINGER", "INSTALLATION", "ACCOUNTS", "RUNTIME", "BUSY", "INVENTORY"]);
  expect(probe.installation).toHaveBeenCalledExactlyOnceWith(config.gate);
  expect(probe.command).toHaveBeenCalledTimes(3);
  probe.inspect.mockImplementation((p: string) => (p === pairingSocket ? valid : undefined));
  const first = check();
  expect(first.registrar).toBe(true);
  probe.inspect.mockImplementation((p: string) => (p === pairingSocket ? { ...valid, ino: 77 } : undefined));
  expect(() => {
    confirmSnapshot(first, check());
  }).toThrow();
});

test.each([
  ["instance", "INSTANCE"],
  ["loopback", "INSTANCE"],
  ["linger", "LINGER"],
  ["query", "LINGER"],
  ["key", "INSTALLATION"],
  ["group", "ACCOUNTS"],
  ["node", "RUNTIME"],
  ["socket", "BUSY"],
  ["window", "BUSY"],
  ["serving", "BUSY"],
  ["held", "BUSY"],
  ["engine", "BUSY"],
  ["archive", "INVENTORY"]
])("出现 %s 时拒绝且保留本次检查阶段 %s", (condition, expected) => {
  switch (condition) {
    case "instance":
      probe.text.mockReturnValueOnce("wrong");
      break;
    case "loopback":
      probe.ip.mockReturnValue({ lo: [{ family: "IPv4", internal: true, address: writerAddress }] });
      break;
    case "linger":
      probe.command.mockReturnValueOnce("no");
      break;
    case "query":
      probe.command.mockImplementationOnce(() => {
        throw Error("unavailable");
      });
      break;
    case "key":
      probe.installation.mockReturnValue({ ...registration, listener: { hostKey: "other" } });
      break;
    case "group":
      probe.command.mockImplementation((p, a) => (p === "/usr/bin/id" ? "1001 1000" : command(p, a)));
      break;
    case "node":
      probe.hash.mockReturnValue(digest("unexpected"));
      break;
    case "socket":
      probe.inspect.mockImplementation((p: string) =>
        p === pairingSocket ? { ...valid, uid: 1000 } : undefined
      );
      break;
    case "window":
      probe.command.mockImplementation((p, a) => (p === "/usr/bin/ss" ? "busy" : command(p, a)));
      break;
    case "serving":
      probe.inspect.mockImplementation((p: string) => (p === CLI_SOCKET ? {} : undefined));
      break;
    case "held":
      probe.inspect.mockImplementation((p: string) => (p.endsWith("/data-run.json") ? {} : undefined));
      break;
    case "engine":
      probe.inspect.mockImplementation((p: string) => (p.endsWith("/engine.sock") ? {} : undefined));
      break;
    case "archive":
      probe.inspect.mockImplementation((p: string) =>
        p.endsWith("/disabled-devices.json") ? {} : undefined
      );
      break;
  }
  let stage = "";
  expect(() =>
    preparationSnapshot(config, (s) => {
      stage = s;
    })
  ).toThrow();
  expect(stage).toBe(expected);
});
