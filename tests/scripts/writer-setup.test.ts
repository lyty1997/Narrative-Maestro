/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：覆盖 Linux 管理员流程依据的完整配置、加载记录及受管公钥对应关系。
 */

import { randomBytes } from "node:crypto";
import { it, expect } from "vitest";
import { createUuidV7, type SshRegistry } from "@narrative-maestro/shared";
import { sshFingerprint } from "../../scripts/remote/authenticated-key.ts";
import { keysMatch } from "../../scripts/remote/installation.ts";
import { chooseNumber } from "../../scripts/remote/system.ts";
import { setupText } from "../../scripts/remote/prepare.ts";
import { freshListener, standardLayout, validRestrictions } from "../../scripts/remote/openssh.ts";
import { authorizedKey, matchWriter, sessionRestrictions } from "../../scripts/remote/restrictions.ts";

const include = "# main\nInclude /etc/ssh/sshd_config.d/*.conf\nUsePAM yes\nAcceptEnv LANG LC_*\n";
const name = "00-narrative-maestro.conf";
it("Linux 虚拟控制台的准备、等待与登记提示可用 ASCII 阅读且保留审核信息", () => {
  const guide = setupText("linux");
  const lines = [
    guide.account,
    guide.changes("nm-lab-writer", 22, 988),
    guide.confirm,
    guide.pending,
    guide.pairing
  ].join("\n");
  expect(lines).toMatch(/^[ -~\n]+$/u);
  for (const token of [
    "nm-lab-writer",
    "22",
    "988",
    "nm-writer",
    name,
    "transport.json",
    "maestro-gate",
    "PREPARE",
    "Ctrl+C"
  ]) {
    expect(lines).toContain(token);
  }
  expect(guide.pending).toContain("[WAIT]");
  expect(guide.pending).not.toContain("service ready");
  expect(setupText("xterm-256color").confirm).toContain("确认");
});
const cloud = ["50-cloud-init.conf", "PasswordAuthentication no"] as const;

it("只接受标准加载来源，忽略注释和空白，拒绝前置片段、改写或条件覆盖", () => {
  const exact = new Map<string, string>([cloud, [name, matchWriter]]);
  expect(standardLayout(include, new Map([cloud]))).toBe(true);
  expect(standardLayout(include, exact)).toBe(true);
  expect(standardLayout("# Match All\n" + include + "# Include something", exact)).toBe(true);
  for (const extra of [
    "InClude other.conf",
    "MAtCH user x",
    "  AllowGroups\tusers",
    "DenyUsers=nm-writer",
    "setenv TEST=1"
  ]) {
    expect(standardLayout(include + extra, exact)).toBe(false);
    expect(standardLayout(include, new Map([["99-local.conf", extra]]))).toBe(false);
  }
  expect(standardLayout(include, new Map([["000.conf", ""]]))).toBe(true);
  for (const other of ["00-a.conf", "00-0.conf", ".hidden.conf", "helper.conf\n"]) {
    expect(standardLayout(include, new Map([[other, ""]]))).toBe(false);
  }
  expect(standardLayout("Port 22\n" + include, exact)).toBe(false);
  expect(standardLayout(include, new Map([[name, matchWriter + " "]]))).toBe(false);
});
it("缺任一条限制、有重复配置或无法核实受限环境时都不就绪", () => {
  const rules = [
    ...sessionRestrictions,
    "StrictModes yes",
    "PermitUserEnvironment no",
    "TrustedUserCAKeys none",
    "ChrootDirectory none"
  ].map((rule) => rule.replace(/^\w+/u, (field) => field.toLowerCase()));
  const expected = [...rules, "acceptenv LANG", "acceptenv LC_*"].join("\n");
  expect(validRestrictions(expected)).toBe(true);
  for (const rule of rules) {
    expect(validRestrictions(expected.replace(rule, ""))).toBe(false);
    expect(validRestrictions(expected + "\n" + rule)).toBe(false);
  }
  for (const change of ["acceptenv *", "setenv PATH=/", "forcecommand none", "permittty yes"])
    expect(validRestrictions(expected + "\n" + change)).toBe(false);
});
it("只认相同 SSH 进程、端口且晚于最后一次配置变更的监听事件", () => {
  const entry = JSON.stringify({
    MESSAGE: "Server listening on :: port 22.",
    _PID: "71",
    __REALTIME_TIMESTAMP: "1000000000000001"
  });
  const at = 1000000000000001000n;
  expect(freshListener(entry, 71, 22, at - 1n)).toBe(true);
  expect(freshListener(entry, 71, 22, at)).toBe(false);
  expect(freshListener(entry, 71, 22, at + 1n)).toBe(false);
  expect(freshListener(entry, 72, 22, 0n)).toBe(false);
  expect(freshListener(entry, 71, 2, 0n)).toBe(false);
  expect(freshListener(entry.replace("listening", "offline"), 71, 22, 0n)).toBe(false);
  expect(freshListener("", 71, 22, 0n)).toBe(false);
  expect(freshListener(entry + "\n" + entry, 71, 22, 0n)).toBe(false);
});
it("空登记对应空公钥文件，设备和受限公钥必须逐个匹配，不接受额外命令或重复", () => {
  const next = () =>
    "ssh-ed25519 " +
    Buffer.concat([Buffer.from("0000000b7373682d6564323535313900000020", "hex"), randomBytes(32)]).toString(
      "base64"
    );
  const a = next(),
    b = next();
  const registry: SshRegistry = {
    transportUid: 805,
    devices: [a, b].map((key) => ({
      deviceId: createUuidV7(),
      fingerprint: sshFingerprint(key),
      entries: [{ entryId: createUuidV7(), assistant: "codex" }]
    }))
  };
  const first = authorizedKey(a),
    second = authorizedKey(b);
  expect(keysMatch({ ...registry, devices: [] }, "")).toBe(true);
  expect(keysMatch(registry, first + second)).toBe(true);
  expect(keysMatch(registry, second + first)).toBe(true);
  for (const data of [
    first,
    first + first,
    first + second + "\n",
    a + "\n" + second,
    first + authorizedKey(next()),
    first + second.trimEnd(),
    first.replace("restrict", "") + second
  ])
    expect(keysMatch(registry, data)).toBe(false);
});

it("新账号与组必须同在系统分配范围，避开只有进程占用的编号和已有用户或组", () => {
  expect(chooseNumber("# SYS_UID_MAX 905\n", new Set([999]), (id) => id === 998)).toBe(997);
  expect(chooseNumber("UID_MIN 901\nGID_MIN 851\n", new Set(), () => false)).toBe(850);
  const small = "SYS_UID_MIN 520\nSYS_GID_MIN 521\nSYS_UID_MAX 523\nSYS_GID_MAX 522\n";
  expect(chooseNumber(small, new Set([522]), () => false)).toBe(521);
  for (const definitions of [small, small + "SYS_UID_MIN 801", "SYS_GID_MAX 0777", "SYS_UID_MAX 1"]) {
    expect(() => chooseNumber(definitions, new Set([522]), (id) => id === 521)).toThrow("编号");
  }
});
