/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：严格核对原生客户端的清单、已登记绝对路径与单一助手目标。
 */

import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { z } from "zod";
import { CliAssistantSchema, SshTargetSchema } from "@narrative-maestro/shared";

export const receipt = "narrative-maestro.json";
export const notice = "NOTICE.txt";
export const windowsStore = "maestro-vault.exe";
export const windowsReminder = "maestro-reminder.exe";
export const windowsUse = "maestro-use.lock";
export const windowsDesktop = "maestro-desktop.exe";
export const digest = (data: string | Buffer): string => createHash("sha256").update(data).digest("hex");
const sha = z.string().regex(/^[a-f0-9]{64}$/u);
export const versionNumber = z.string().regex(/^(?:0|[1-9]\d{0,5})(?:\.(?:0|[1-9]\d{0,5})){2}$/u);
// 只有构建器可选目标。安装器和运行时始终使用下方按本机绑定的清单。
export function packageFor(platform: NodeJS.Platform) {
  const win = platform === "win32";
  const client = win ? "narrative-maestro.exe" : "narrative-maestro";
  const setup = win ? "maestro-setup.exe" : "maestro-setup";
  const files = win
    ? [client, notice, windowsStore, windowsReminder, windowsUse, windowsDesktop]
    : [client, notice];
  const manifest = z
    .strictObject({
      version: versionNumber,
      platform: z.enum(["win32", "linux"]),
      arch: z.literal("x64"),
      protocol: z.literal(2),
      files: z.union([
        z.strictObject({ [client]: sha, [notice]: sha }),
        z
          .strictObject({
            [client]: sha,
            [notice]: sha,
            [windowsStore]: sha,
            [windowsReminder]: sha.optional(),
            [windowsUse]: z.literal(digest("")).optional(),
            [windowsDesktop]: sha.optional()
          })
          .refine(() => win)
      ])
    })
    .refine((row) => row.platform === platform && row.arch === process.arch);
  return { client, setup, files, manifest };
}
export const { client, setup, files, manifest } = packageFor(process.platform);
export type Manifest = z.infer<typeof manifest>;
// 兼容没有凭据组件或提醒窗口的旧包。升级、校验和卸载只处理该版登记的固定文件。
export function releaseFiles(release: Manifest) {
  return files.filter((name) => Object.hasOwn(release.files, name));
}
export const assistant = CliAssistantSchema;
export const target = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("local"), port: z.int().min(1).max(65535) }),
  SshTargetSchema
]);
const entry = z.strictObject({
  entry_id: z.uuidv7(),
  assistant,
  target: target.nullable()
});
export type Entry = z.infer<typeof entry>;

const registration = z.strictObject({
  path: z.string(),
  package: manifest,
  entry,
  // 仅在作者勾选并成功安装时记录。旧登记没有归属凭据，不据此认领用户目录中的同名文件。
  skill_sha256: sha.optional(),
  skill_copies: z.partialRecord(assistant, sha).optional(),
  mcp_hosts: z
    .array(z.enum(["antigravity", "codex"]))
    .max(2)
    .optional()
});
export type Registration = z.infer<typeof registration>;
// 版本或 Skill 可升级。目录、入口、设备或目标变更时绝不接管历史委托。
export const ownerOf = (registration: Registration) =>
  digest(JSON.stringify([dirname(dirname(registration.path)), registration.entry]));
export const installPath = (root: string, version: string): string =>
  join(root, "v" + versionNumber.parse(version), client);

export function encode(row: Registration): string {
  const data = registration.parse(row);
  return JSON.stringify({ ...data, sha256: digest(JSON.stringify(data)) }, null, 2) + "\n";
}

// 校验值用于发现手工改写。可信来源必须在运行安装程序之前由作者独立核对。
export function decode(text: string, root: string): Registration {
  const { sha256, ...data } = registration.extend({ sha256: sha }).parse(JSON.parse(text));
  if (sha256 !== digest(JSON.stringify(data))) throw new Error("登记校验值不符");
  if (text !== encode(data) || data.path !== installPath(root, data.package.version))
    throw new Error("登记内容已更改");
  return data;
}

// 补装 Skill 不改变已核实的程序、助手和写作机，也不打断正在使用的授权。
export function sameClient(a: Registration, b: Registration): boolean {
  const identity = (row: Registration) =>
    encode({ ...row, skill_sha256: undefined, skill_copies: undefined, mcp_hosts: undefined });
  return identity(a) === identity(b);
}

export function compareVersion(a: string, b: string): number {
  const parts = versionNumber.parse(b).split(".");
  for (const [index, part] of versionNumber.parse(a).split(".").entries()) {
    const diff = Number(part) - Number(parts[index]);
    if (diff) return diff;
  }
  return 0;
}
