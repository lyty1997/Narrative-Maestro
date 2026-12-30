/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：按专用测试机的固定传送角色检查现有 SSH 路径及停用账号，不生成登录权限。
 */
import { z } from "zod";
import { SshFingerprintSchema, SshPublicKeySchema } from "@narrative-maestro/shared";
import { digest } from "../native/package.ts";
import { sshFingerprint } from "../remote/authenticated-key.ts";
import { suspended } from "../remote/system.ts";
import { writerInstance, writerAddress, clientAddress } from "./dedicated.ts";
import { guard } from "./lab.ts";
import { preparationPins } from "./managed-linux-inspect.ts";

export const transferUser = "nm-lab-transfer";
export const transferHome = "/var/lib/nm348-transfer";

// sudo 的 use_pty 会让子进程持有 /dev/pts/N，仍须沿祖先回到本机虚拟控制台。
export function requireConsole(start: number, stat: (pid: number) => string) {
  let pid = start;
  let consoleSeen = false;
  for (let count = 0; pid > 1; count++) {
    guard(count < 64);
    const row = stat(pid);
    const end = row.lastIndexOf(")");
    guard(row.startsWith(String(pid) + " (") && end > 0);
    const name = row.slice(row.indexOf("(") + 1, end);
    guard(!/^sshd(?:$|[-: ])/u.test(name));
    const fields = row.slice(end + 2).split(" ");
    const device = Number(fields[4]);
    guard(Number.isInteger(device));
    if (device > 1024 && device < 1088) consoleSeen = true;
    pid = Number(fields[1]);
    guard(Number.isSafeInteger(pid) && pid >= 1);
  }
  guard(consoleSeen);
}
const hash = z.hash("sha256");
// 公开指纹由构建方独立比对后在封装时指定，不能取待复制文件自报的值。
const publicPins = z.strictObject({
  source: z
    .ipv4()
    .refine(
      (s) =>
        s.startsWith("192.168.0.") &&
        !["192.168.0.0", "192.168.0.255", writerAddress, clientAddress].includes(s)
    ),
  writer: hash,
  key: hash,
  fingerprint: SshFingerprintSchema
});
export const transferPins = preparationPins.extend(publicPins.shape);
export type TransferPins = z.infer<typeof transferPins>;
export const transferReceipt = publicPins.extend({
  account: z.literal(transferUser),
  uid: z.int().min(1).max(999),
  tag: z.string().regex(/^nm348-[0-9a-f]{24}$/u),
  instance: z.literal(writerInstance),
  image: hash,
  policy: hash,
  inode: z.string().regex(/^[1-9][0-9]{0,19}$/u),
  volume: z.string().regex(/^[0-9]{1,20}$/u)
});
export type TransferReceipt = z.infer<typeof transferReceipt>;

// 不能裁剪、归一换行、接受前置选项或多行。封存的公开材料没有登录用途。
export function confirmTransferKey(bytes: Buffer, writer: Buffer, expected: z.infer<typeof publicPins>) {
  guard(digest(bytes) === expected.key && digest(writer) === expected.writer);
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  const suffix = " nm348-transfer-164\r\n";
  guard(text.endsWith(suffix));
  const key = SshPublicKeySchema.parse(text.slice(0, -suffix.length));
  guard(sshFingerprint(key) === expected.fingerprint);
  const raw = Buffer.from(key.slice("ssh-ed25519 ".length), "base64").subarray(-32);
  const der = Buffer.from(writer.toString("utf8").trimEnd(), "base64url");
  guard(der.length === 44 && der.subarray(0, 12).toString("hex") === "302a300506032b6570032100");
  guard(der.toString("base64url") + "\n" === writer.toString("utf8"));
  guard(!raw.equals(der.subarray(-32)) && !raw.equals(Buffer.alloc(32)));
}

export function validateLoginDefaults(text: string) {
  const entries = text.split("\n").map((line) => line.split("#", 1)[0]?.trim() ?? "");
  guard(!entries.some((line) => /^USERDEL_CMD(?:\s|=|$)/u.test(line)));
  const values = entries.filter((line) => /^USERGROUPS_ENAB(?:\s|=|$)/u.test(line));
  guard(values.length === 1 && /^USERGROUPS_ENAB\s+yes$/u.test(values[0] ?? ""));
}

// 现有产品要求全机仅有一处产品 Match，不能再追加第二处或重载。停用账号
// 的家目录由 root 独占写入，里面没有 .ssh。拒绝任何额外的公钥或认证来源。
export function inspectTransferPolicy(text: string) {
  const settings = new Map<string, string[]>();
  for (const line of text.split("\n")) {
    const index = line.indexOf(" ");
    guard(index > 0 && !/[\r\0]/u.test(line));
    const key = line.slice(0, index);
    const data = settings.get(key) ?? [];
    data.push(line.slice(index + 1));
    settings.set(key, data);
  }
  function only(key: string) {
    const values = settings.get(key);
    guard(values?.length === 1 && values[0]);
    return values[0];
  }
  for (const name of ["strictmodes", "usepam", "pubkeyauthentication"]) guard(only(name) === "yes");
  for (const name of [
    "hostbasedauthentication",
    "kbdinteractiveauthentication",
    "permitemptypasswords",
    "permituserenvironment",
    "permittunnel"
  ])
    guard(only(name) === "no");
  for (const name of ["kerberosauthentication", "gssapiauthentication"]) {
    if (settings.has(name)) guard(only(name) === "no");
  }
  for (const name of [
    "trustedusercakeys",
    "authorizedkeyscommand",
    "authorizedprincipalscommand",
    "authorizedprincipalsfile",
    "forcecommand",
    "chrootdirectory"
  ])
    guard(only(name) === "none");
  guard(["any", "publickey"].includes(only("authenticationmethods")));
  guard(["yes", "no"].includes(only("passwordauthentication")));
  guard(only("pubkeyacceptedalgorithms").split(",").includes("ssh-ed25519"));
  const keys = only("authorizedkeysfile");
  guard(keys === ".ssh/authorized_keys" || keys === ".ssh/authorized_keys .ssh/authorized_keys2");
  guard((settings.get("acceptenv") ?? []).every((s) => s === "LANG" || s === "LC_*"));
  guard((settings.get("setenv") ?? []).every((s) => s === "none"));
  return digest(text);
}

// 避免使用已分配给用户命名空间的编号或接管旧同名账号留下的映射。
export function checkSubIds(source: string, uid: number) {
  guard(Number.isSafeInteger(uid) && uid > 0 && uid < 1000);
  for (const raw of source.split("\n")) {
    if (!raw || raw.startsWith("#")) continue;
    const match = /^([^:\s]+):([0-9]+):([0-9]+)$/u.exec(raw);
    guard(match);
    const [, name, first, size] = match;
    const low = Number(first);
    const high = low + Number(size);
    guard(name !== transferUser && Number(name) !== uid);
    guard(Number.isSafeInteger(high) && high > low && high <= 4294967296);
    guard(uid < low || uid >= high);
  }
}

export interface DisabledAccount {
  readonly byName: string;
  readonly byNumber: string;
  readonly groupName: string;
  readonly groupNumber: string;
  readonly groups: string;
  readonly status: string;
  readonly expiry: string;
}
// 仅新建后的首次核对允许报告缺失的到期字段，不能把这种状态用于 CHECK 或撤回。
export function checkedExpiry(state: DisabledAccount, binding: Pick<TransferReceipt, "uid" | "tag">) {
  const { uid, tag } = binding;
  const row = [transferUser, "x", uid, uid, tag, transferHome, suspended].join(":");
  const group = transferUser + ":x:" + String(uid) + ":";
  guard(state.byName === row && state.byNumber === row);
  guard(state.groupName === group && state.groupNumber === group && state.groups === String(uid));
  const fields = state.status.split(/\s+/u);
  guard(fields.length === 7 && fields[0] === transferUser && fields[1] === "L");
  const expiry = state.expiry.split("\n").filter((s) => s.startsWith("Account expires"));
  guard(expiry.length === 1);
  const line = expiry[0] ?? "";
  if (/^Account expires\s*:\s*never$/u.test(line)) return "unset";
  guard(/^Account expires\s*:\s*(?:Jan 0?2, 1970|1970-01-02)$/u.test(line));
  return "expired";
}
export function confirmDisabled(state: DisabledAccount, binding: Pick<TransferReceipt, "uid" | "tag">) {
  guard(checkedExpiry(state, binding) === "expired");
}
