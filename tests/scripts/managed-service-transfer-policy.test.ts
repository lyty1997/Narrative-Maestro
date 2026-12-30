/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：以合成 OpenSSH 和账号查询结果验证独立传送身份的停用前提，不调用系统命令。
 */
import { createHash } from "node:crypto";
import { expect, test } from "vitest";
import {
  checkSubIds,
  confirmDisabled,
  confirmTransferKey,
  inspectTransferPolicy,
  requireConsole,
  transferPins,
  transferHome,
  transferUser,
  validateLoginDefaults
} from "../../scripts/cross-machine/managed-service-transfer-policy.ts";

const sample = Buffer.concat([
  Buffer.from("0000000b7373682d6564323535313900000020", "hex"),
  Buffer.alloc(32, 2)
]);
const line = Buffer.from("ssh-ed25519 " + sample.toString("base64") + " nm348-transfer-164\r\n", "utf8");
function writerKey(byte: number) {
  const data = Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), Buffer.alloc(32, byte)]);
  return Buffer.from(data.toString("base64url") + "\n");
}
const writer = writerKey(3);
function sha(bytes: Buffer) {
  return createHash("sha256").update(bytes).digest("hex");
}
const pins = transferPins.parse({
  node: "a".repeat(64),
  gate: "b".repeat(64),
  hostKey: "c".repeat(64),
  key: sha(line),
  writer: sha(writer),
  source: "192.168.0.163",
  fingerprint: "SHA256:" + createHash("sha256").update(sample).digest("base64").slice(0, -1)
});

test("公钥完整文件摘要、OpenSSH 二进制指纹和回执身份分别核实，校验不改变 CRLF", () => {
  const before = Buffer.from(line);
  confirmTransferKey(line, writer, pins);
  expect(line).toEqual(before);
  expect(() => {
    confirmTransferKey(line, writer, { ...pins, key: "9".repeat(64) });
  }).toThrow();
  expect(() => {
    confirmTransferKey(line, writer, { ...pins, fingerprint: "SHA256:" + "A".repeat(43) });
  }).toThrow();
  expect(() => {
    confirmTransferKey(line, writerKey(2), { ...pins, writer: sha(writerKey(2)) });
  }).toThrow();
  expect(() => {
    confirmTransferKey(line, writerKey(4), pins);
  }).toThrow();
});
test.each(["lf", "two", "option", "other", "bom", "blank"] as const)(
  "即便文件摘要对上也拒绝异常传送公钥 %s",
  (kind) => {
    const text = line.toString("utf8");
    const other = Buffer.from(
      {
        lf: text.replace("\r", ""),
        two: text + text,
        option: "restrict " + text,
        other: text.replace("-164", "-168"),
        bom: "\uFEFF" + text,
        blank: text + "\n"
      }[kind]
    );
    expect(() => {
      confirmTransferKey(other, writer, { ...pins, key: sha(other) });
    }).toThrow();
  }
);
test("Linux 本机控制台可经 sudo 的伪终端复核，独立伪终端、SSH 祖先及异常链中止", () => {
  const first = "5 (prepare) S 4 3 3 34816";
  const second = "4 (sudo) S 1 3 3 1025";
  requireConsole(5, (pid) => (pid === 5 ? first : second));
  for (const tail of [
    "4 (sudo) S 1 3 3 34816",
    "4 (sshd-session) S 1 3 3 1025",
    "4 (bash) S 4 3 3 1025",
    "",
    "3 (sudo) S 1 3 3 1025"
  ]) {
    expect(() => {
      requireConsole(5, (pid) => (pid === 5 ? first : tail));
    }).toThrow();
  }
});
test("私有组清理须核对系统默认值，不接受其他删除命令", () => {
  const normal = "# USERDEL_CMD   foo\nUSERGROUPS_ENAB yes\n";
  validateLoginDefaults(normal);
  for (const other of ["", normal + normal, normal + "USERDEL_CMD /path", "USERGROUPS_ENAB no"]) {
    expect(() => {
      validateLoginDefaults(other);
    }).toThrow();
  }
});

const standard = [
  "strictmodes yes",
  "usepam yes",
  "pubkeyauthentication yes",
  "hostbasedauthentication no",
  "kbdinteractiveauthentication no",
  "permitemptypasswords no",
  "permituserenvironment no",
  "permittunnel no",
  "kerberosauthentication no",
  "gssapiauthentication no",
  "trustedusercakeys none",
  "authorizedkeyscommand none",
  "authorizedprincipalscommand none",
  "authorizedprincipalsfile none",
  "forcecommand none",
  "chrootdirectory none",
  "authenticationmethods any",
  "passwordauthentication yes",
  "pubkeyacceptedalgorithms rsa-sha2-512,ssh-ed25519",
  "authorizedkeysfile .ssh/authorized_keys .ssh/authorized_keys2",
  "acceptenv LANG",
  "acceptenv LC_*"
];
test("只读核对 Ubuntu 现有 SSH 设置，标准的默认公钥路径及仅主路径都可预备", () => {
  const text = standard.join("\n");
  expect(inspectTransferPolicy(text)).toHaveLength(64);
  expect(inspectTransferPolicy(text.replace(" .ssh/authorized_keys2", ""))).not.toBe(
    inspectTransferPolicy(text)
  );
});
test.each([
  "strictmodes no",
  "usepam no",
  "pubkeyauthentication no",
  "hostbasedauthentication yes",
  "kbdinteractiveauthentication yes",
  "permitemptypasswords yes",
  "permituserenvironment yes",
  "permittunnel yes",
  "kerberosauthentication yes",
  "gssapiauthentication yes",
  "trustedusercakeys /other",
  "authorizedkeyscommand other",
  "authorizedprincipalscommand other",
  "authorizedprincipalsfile other",
  "forcecommand internal-sftp",
  "chrootdirectory other",
  "authenticationmethods password",
  "passwordauthentication unknown",
  "pubkeyacceptedalgorithms rsa-sha2-512",
  "authorizedkeysfile .ssh/authorized_keys /other",
  "acceptenv *",
  "setenv NAME=X"
])("已有 SSH 策略含 %s 不能接管或放行", (bad) => {
  const key = bad.slice(0, bad.indexOf(" ") + 1);
  const changed = [...standard.filter((s) => !s.startsWith(key)), bad].join("\n");
  expect(() => inspectTransferPolicy(changed)).toThrow();
});
test("关键信息重复、缺失或混入回车均不通过", () => {
  const text = standard.join("\n");
  expect(() => inspectTransferPolicy(text + "\nusepam yes")).toThrow();
  expect(() => inspectTransferPolicy(standard.slice(1).join("\n"))).toThrow();
  expect(() => inspectTransferPolicy(text + "\r")).toThrow();
});
test("子映射跨过待用编号、旧同名或同号映射均需保留现场", () => {
  expect(() => {
    checkSubIds("ordinary:100000:65536\nother:810:10\n", 820);
  }).not.toThrow();
  for (const value of [
    "other:810:11",
    "other:820:1",
    "other:0:0",
    transferUser + ":100000:65536",
    "820:100000:65536",
    "malformed",
    "user:0:4294967297"
  ]) {
    expect(() => {
      checkSubIds(value, 820);
    }).toThrow();
  }
});
const binding = { uid: 820, tag: "nm348-" + "3".repeat(24) };
const row = [transferUser, "x", "820", "820", binding.tag, transferHome, "/usr/sbin/nologin"].join(":");
const group = transferUser + ":x:820:";
const disabled = {
  byName: row,
  byNumber: row,
  groupName: group,
  groupNumber: group,
  groups: "820",
  status: transferUser + " L 2026-12-30 0 99999 7 -1",
  expiry: "Last password change : never\nAccount expires\t\t: Jan 02, 1970"
};
test("按名称和数字双向确认锁密码、独占组、无交互 shell 及已过期", () => {
  expect(() => {
    confirmDisabled(disabled, binding);
  }).not.toThrow();
  expect(() => {
    confirmDisabled({ ...disabled, expiry: "Account expires : 1970-01-02" }, binding);
  }).not.toThrow();
});
test.each(["byName", "byNumber", "groupName", "groupNumber", "groups", "status", "expiry"] as const)(
  "停用状态 %s 不完整时回退不能认领账号",
  (key) => {
    expect(() => {
      confirmDisabled({ ...disabled, [key]: "" }, binding);
    }).toThrow();
  }
);
test.each([
  { byName: row.replace("nologin", "sh"), byNumber: row.replace("nologin", "sh") },
  { byName: row.replace(binding.tag, "other"), byNumber: row.replace(binding.tag, "other") },
  { groupName: group + "someone", groupNumber: group + "someone" },
  { groups: "820 998" },
  { status: disabled.status.replace(" L ", " P ") },
  { expiry: "Account expires : never" },
  { expiry: disabled.expiry + "\nAccount expires : Jan 02, 1970" }
])("停用账号有冲突时拒绝 %j", (override) => {
  expect(() => {
    confirmDisabled({ ...disabled, ...override }, binding);
  }).toThrow();
});
