/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：严格核对原生客户端的清单、已登记绝对路径与单一助手目标。
 */

import { createHash } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import { CliAssistantSchema, SshTargetSchema } from "@narrative-maestro/shared";

export const client = process.platform === "win32" ? "narrative-maestro.exe" : "narrative-maestro";
export const setup = process.platform === "win32" ? "maestro-setup.exe" : "maestro-setup";
export const receipt = "narrative-maestro.json";
export const notice = "NOTICE.txt";
export const windowsStore = "maestro-vault.exe";
export const files = process.platform === "win32" ? [client, notice, windowsStore] : [client, notice];
export const digest = (data: string | Buffer): string => createHash("sha256").update(data).digest("hex");
const sha = z.string().regex(/^[a-f0-9]{64}$/u);
export const versionNumber = z.string().regex(/^(?:0|[1-9]\d{0,5})(?:\.(?:0|[1-9]\d{0,5})){2}$/u);
export const manifest = z
  .strictObject({
    version: versionNumber,
    platform: z.enum(["win32", "linux"]),
    arch: z.literal("x64"),
    protocol: z.literal(2),
    files: z.union([
      z.strictObject({ [client]: sha, [notice]: sha }),
      z
        .strictObject({ [client]: sha, [notice]: sha, [windowsStore]: sha })
        .refine(() => process.platform === "win32")
    ])
  })
  .refine((row) => row.platform === process.platform && row.arch === process.arch);
export type Manifest = z.infer<typeof manifest>;
// 旧版本只有主程序和声明文件。升级、校验和卸载只处理该版登记的固定文件。
export function releaseFiles(release: Manifest) {
  return files.filter((name) => name !== windowsStore || Object.hasOwn(release.files, windowsStore));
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
  skill_sha256: sha.optional()
});
export type Registration = z.infer<typeof registration>;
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
  return encode({ ...a, skill_sha256: undefined }) === encode({ ...b, skill_sha256: undefined });
}

export function compareVersion(a: string, b: string): number {
  const parts = versionNumber.parse(b).split(".");
  for (const [index, part] of versionNumber.parse(a).split(".").entries()) {
    const diff = Number(part) - Number(parts[index]);
    if (diff) return diff;
  }
  return 0;
}
