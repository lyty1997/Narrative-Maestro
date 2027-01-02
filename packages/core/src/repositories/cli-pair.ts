/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：限定本机和受信通道可用的登记身份与外部授权解析结果。
 */

import type { CliAssistant, CliBeginPayload, RemovedDevice, SshDevice } from "@narrative-maestro/shared";
import type { TenantContext } from "../context.ts";

// 只有写作机从连接身份填入设备和获准入口。本机直连固定为 null。
export type CliChannel = null | {
  readonly deviceId: string;
  // 只由受信通道在原连接完成前台登记后提供，允许原申请重试。
  readonly foregroundSession?: string;
  readonly entries: readonly { readonly entryId: string; readonly assistant: CliAssistant }[];
};
export interface CliSessionProof {
  readonly sessionId: string;
  readonly channel: CliChannel;
  readonly shared?: true;
  readonly proofDigest: string;
  readonly pairCode: string;
}
export type CliCredential = string | CliSessionProof;
export type CliPrincipal = { actor: TenantContext } | { pendingUntil: Date };
export interface CliPreviewRecord {
  readonly sessionId: string;
  readonly deviceName: string;
  readonly assistant: CliAssistant | null;
  readonly pendingUntil: Date;
}

export interface CliEndPrincipal {
  readonly actor: TenantContext;
  readonly entryId: string | null;
  readonly grantId: string;
  readonly projectId: string | null;
}
export type DeviceOwner = TenantContext & { readonly loginDigest: string };
export interface DeviceStates {
  pending: string[];
  disabled: string[];
}
export interface CliIdentityReader {
  deviceStates(
    devices: readonly SshDevice[],
    removed: readonly RemovedDevice[]
  ): Promise<DeviceStates | null>;
  disableDevice(device: SshDevice): Promise<boolean>;
  clearDevice(device: SshDevice): Promise<boolean>;
  activateDevice(device: SshDevice, owner?: DeviceOwner): Promise<boolean>;
  resolveEnd(source: CliSessionProof, operationId: string): Promise<CliEndPrincipal | null>;
  webOwner(deviceId: string, fingerprint: string): Promise<TenantContext | null>;
  connectedDevice(fingerprint: string, independentSession: string | null): Promise<string | null>;
  resolve(pairCode: string): Promise<TenantContext | null>;
  begin(source: CliSessionProof, input: CliBeginPayload): Promise<Date | null>;
  inspect(source: CliSessionProof): Promise<CliPrincipal | null>;
  preview(pairCode: string, actor?: TenantContext): Promise<CliPreviewRecord | null>;
}
