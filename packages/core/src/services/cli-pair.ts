/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：从受信通道和客户端证明建立一次性申请，只允许作者预览未使用的公开信息。
 */

import { createHash } from "node:crypto";
import type { CliBeginPayload, CliPreview, SshDevice, SshRegistry } from "@narrative-maestro/shared";
import type { WithSystemTransaction } from "../db/transaction.ts";
import { DomainError } from "../errors.ts";
import type { TenantContext } from "../context.ts";
import type { CliChannel, CliSessionProof, DeviceOwner } from "../repositories/cli-pair.ts";

export function cliSessionProof(
  channel: CliChannel,
  sessionId: string,
  proof: string,
  version: 2 | 3 = 2
): CliSessionProof {
  const raw = Buffer.from(proof, "base64url");
  try {
    if (raw.length !== 32 || raw.toString("base64url") !== proof) throw new DomainError("cli.grant_invalid");
    const digest = (prefix: string) =>
      createHash("sha256").update(prefix, "ascii").update(raw).digest("base64url");
    return {
      channel: structuredClone(channel),
      ...(version === 3 && { shared: true as const }),
      sessionId,
      pairCode: digest("nm-pair-v2"),
      proofDigest: digest("nm-proof-v2")
    };
  } finally {
    raw.fill(0);
  }
}

export function createPairService(withSystemTransaction: WithSystemTransaction) {
  return {
    // 只能由写作机受信通道传入，网页和回环接口都不提供按公钥查询设备的操作。
    async pendingDevices(devices: readonly SshDevice[]): Promise<string[] | null> {
      const states = await withSystemTransaction((tx) => tx.cliIdentity.deviceStates(devices, []));
      return states && !states.disabled.length ? states.pending : null;
    },
    async deviceStates(registry: SshRegistry) {
      return withSystemTransaction((tx) =>
        tx.cliIdentity.deviceStates(registry.devices, registry.removed ?? [])
      );
    },
    // 禁用先独立提交。后续断开、清理或应答失败都不得恢复该设备。
    async disableDevice(device: SshDevice): Promise<boolean> {
      return withSystemTransaction((tx) => tx.cliIdentity.disableDevice(device));
    },
    async clearDevice(device: SshDevice): Promise<boolean> {
      return withSystemTransaction((tx) => tx.cliIdentity.clearDevice(device));
    },
    async activateDevice(device: SshDevice, owner?: DeviceOwner): Promise<boolean> {
      return withSystemTransaction((tx) => tx.cliIdentity.activateDevice(device, owner));
    },
    async connectedDevice(fingerprint: string, independentSession: string | null): Promise<string | null> {
      return withSystemTransaction((tx) => tx.cliIdentity.connectedDevice(fingerprint, independentSession));
    },
    async webOwner(deviceId: string, fingerprint: string): Promise<TenantContext | null> {
      return withSystemTransaction((tx) => tx.cliIdentity.webOwner(deviceId, fingerprint));
    },
    async begin(source: CliSessionProof, input: CliBeginPayload) {
      const { channel } = source;
      if (
        input.pair_code !== source.pairCode ||
        ("entry_id" in input
          ? source.shared ||
            (channel !== null &&
              !channel.entries.some((e) => e.entryId === input.entry_id && e.assistant === input.assistant))
          : !source.shared || !channel || channel.foregroundSession !== undefined)
      )
        throw new DomainError("cli.grant_invalid");
      const until = await withSystemTransaction((tx) => tx.cliIdentity.begin(source, input));
      if (!until) throw new DomainError("cli.grant_invalid");
      return { session_id: source.sessionId, pair_code: source.pairCode, pending_until: until.toISOString() };
    },
    async preview(code: string, actor?: TenantContext): Promise<CliPreview> {
      const pending = await withSystemTransaction((tx) => tx.cliIdentity.preview(code, actor));
      if (!pending) throw new DomainError("cli.grant_invalid");
      return {
        session_id: pending.sessionId,
        ...(pending.assistant === null
          ? { sharing: "device" as const, mode: "independent" as const }
          : { assistant: pending.assistant }),
        device_name: pending.deviceName,
        pending_until: pending.pendingUntil.toISOString()
      };
    }
  };
}
