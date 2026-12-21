/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：两端只接受专用地址、规范的 OpenSSH 公钥及固定接入点，杜绝外来启动选项。
 */

import { z } from "zod";
import { CliAssistantSchema } from "./api/cli-session.ts";
import { DRAFT_REQUEST_BYTES } from "./draft-ranges.ts";

// ssh-keygen 输出的公钥去掉末尾注释。固定前缀包含算法名和 32 字节长度，
// 最后一字节的低两位与公钥首字节共用一位 base64 字符。
export const SshPublicKeySchema = z
  .string()
  .regex(/^ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI[A-P][A-Za-z0-9+/]{42}$/u);
export const SshFingerprintSchema = z.string().regex(/^SHA256:[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]$/u);
export const MachineNameSchema = z
  .string()
  .min(1)
  .max(100)
  .refine((v) => v === v.trim() && !/[\p{Cc}\p{Cf}]/u.test(v));
export const MachineAddressSchema = z.union([
  z.ipv4(),
  z.ipv6().refine((v) => !v.includes("%")),
  z.hostname().refine((v) => /[a-z]/iu.test(v) && /^[a-z0-9.][a-z0-9.-]*$/iu.test(v))
]);
export const SshTargetSchema = z.strictObject({
  kind: z.literal("ssh"),
  device_id: z.uuid(),
  name: MachineNameSchema,
  host: MachineAddressSchema,
  port: z.int().min(1).max(65535),
  account: z.literal("nm-writer"),
  host_key: SshPublicKeySchema
});
export type SshTarget = z.infer<typeof SshTargetSchema>;
export const CLI_SOCKET = "/run/narrative-maestro/cli.sock";
export const CLI_GATE = "/usr/local/lib/narrative-maestro/maestro-gate";
// 本机管理员在同一 Unix 通道上检查写作服务。来源由系统辨识，传输账号无权发送。
export const CLI_WRITER_STATUS = JSON.stringify({ v: 2, op: "status" });
export const WriterStatusSchema = z.strictObject({
  v: z.literal(2),
  uid: z.int().positive(),
  transportUid: z.int().positive()
});
export const CLI_CONFIG = "/etc/narrative-maestro/transport.json";
export const CLI_FRAME_BYTES = DRAFT_REQUEST_BYTES;
export const CLI_REQUEST_MS = 60_000;
export const CLI_IDLE_MS = 15 * 60_000;
export const CLI_LIFETIME_MS = 8 * 3600_000;
export const CLI_SHUTDOWN_MS = 5_000;

// 专用账号只能向套接字写入请求。登记文件由本机管理员维护，业务数据库另核对启用状态。
export const SshDeviceSchema = z
  .strictObject({
    deviceId: z.uuid(),
    fingerprint: SshFingerprintSchema,
    entries: z
      .array(z.strictObject({ entryId: z.uuidv7(), assistant: CliAssistantSchema }))
      .min(1)
      .max(4)
  })
  .refine(({ entries }) => new Set(entries.map((e) => e.entryId)).size === entries.length);
export type SshDevice = z.infer<typeof SshDeviceSchema>;
export const SshRegistrySchema = z
  .strictObject({
    transportUid: z.int().positive(),
    devices: z.array(SshDeviceSchema)
  })
  .refine(
    ({ devices }) =>
      new Set(devices.map((d) => d.fingerprint)).size === devices.length &&
      new Set(devices.map((d) => d.deviceId)).size === devices.length
  );
export type SshRegistry = z.infer<typeof SshRegistrySchema>;
