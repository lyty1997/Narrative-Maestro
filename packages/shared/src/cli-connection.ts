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
  .refine((v) => v === v.trim() && !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(v));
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
  transportUid: z.int().positive(),
  pending: z.array(z.uuid()).optional(),
  disabled: z.array(z.uuid()).optional()
});
// 内核确认管理端身份后才可解析。只传选择的设备号，身份取自服务的受管清单。
export const WriterRemoveSchema = z.strictObject({
  v: z.literal(2),
  op: z.literal("remove"),
  device_id: z.uuid().toLowerCase()
});
export const CLI_CONFIG = "/etc/narrative-maestro/transport.json";
export const CLI_FRAME_BYTES = DRAFT_REQUEST_BYTES;
export const CLI_REQUEST_MS = 60_000;
export const CLI_IDLE_MS = 15 * 60_000;
export const CLI_LIFETIME_MS = 8 * 3600_000;
export const CLI_SHUTDOWN_MS = 5_000;

// 申请与答复只包含公开信息。指纹以文件或粘贴的原始 UTF-8 字节为准。
export const DEVICE_BYTES = 32 * 1024;
const hash = z.string().regex(/^[a-f0-9]{64}$/u);
const requestId = z.uuid().toLowerCase();
const requestFields = { v: z.literal(2), request_id: requestId };
export const DeviceRequestSchema = z
  .strictObject({
    ...requestFields,
    device_name: MachineNameSchema,
    ssh_public_key: SshPublicKeySchema,
    entries: z
      .array(z.strictObject({ entry_id: z.uuidv7().toLowerCase(), assistant: CliAssistantSchema }))
      .min(1)
      .max(4),
    hello_public_key: z.base64url().min(1).max(2048).optional()
  })
  .refine(({ entries }) => new Set(entries.map((e) => e.entry_id)).size === entries.length);
export type DeviceRequest = z.infer<typeof DeviceRequestSchema>;
export const DeviceAnswerSchema = z.strictObject({
  ...requestFields,
  request_sha256: hash,
  ...SshTargetSchema.omit({ kind: true, name: true }).shape,
  writer_name: MachineNameSchema
});
export type DeviceAnswer = z.infer<typeof DeviceAnswerSchema>;
export const DeviceCheckSchema = z.strictObject({
  ...requestFields,
  op: z.enum(["device.test", "device.activate"]),
  request_sha256: hash,
  answer_sha256: hash
});
export type DeviceCheck = z.infer<typeof DeviceCheckSchema>;
export const DeviceTestSchema = z.strictObject({ v: z.literal(2), host_key: SshPublicKeySchema });
export const DeviceActivatedSchema = z.strictObject({ activated: z.literal(true) });

// 专用账号只能向套接字写入请求。登记文件由本机管理员维护，业务数据库另核对启用状态。
export const SshDeviceSchema = z
  .strictObject({
    deviceId: z.uuid(),
    fingerprint: SshFingerprintSchema,
    // 原始公开对象由本机管理员写入。旧的管理员预设没有申请，不能走首次核对。
    enrollment: z
      .strictObject({
        request: z.string().min(1).max(DEVICE_BYTES),
        answer: z.string().min(1).max(DEVICE_BYTES)
      })
      .optional(),
    entries: z
      .array(z.strictObject({ entryId: z.uuidv7(), assistant: CliAssistantSchema }))
      .min(1)
      .max(4)
  })
  .refine(({ entries }) => new Set(entries.map((e) => e.entryId.toLowerCase())).size === entries.length);
export type SshDevice = z.infer<typeof SshDeviceSchema>;
export const RemovedDeviceSchema = z.strictObject({
  deviceId: z.uuid(),
  fingerprint: SshFingerprintSchema,
  request: z.strictObject({ id: requestId, sha256: hash }).optional()
});
export type RemovedDevice = z.infer<typeof RemovedDeviceSchema>;
export const SshRegistrySchema = z
  .strictObject({
    transportUid: z.int().positive(),
    devices: z.array(SshDeviceSchema),
    removed: z.array(RemovedDeviceSchema).optional()
  })
  .refine(({ devices, removed = [] }) => {
    const all = [...devices, ...removed];
    return (
      new Set(all.map((d) => d.fingerprint)).size === all.length &&
      new Set(all.map((d) => d.deviceId.toLowerCase())).size === all.length
    );
  });
export type SshRegistry = z.infer<typeof SshRegistrySchema>;
