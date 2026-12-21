/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：本人确认只认原设备、原授权及写作机的单次挑战。服务端核验后按原操作号返回结果。
 */

import { constants, randomBytes, verify } from "node:crypto";
import type {
  CliRenewStatus,
  CliRenewChallengePayload,
  CliRenewConfirmPayload,
  CliRenewChallenge,
  CliRenewResult
} from "@narrative-maestro/shared";
import { DomainError } from "../errors.ts";
import type { CliSessionProof } from "../repositories/cli-pair.ts";
import type { RenewalMaterial } from "../repositories/cli-renewal.ts";
import type { CliServiceDeps } from "./cli-service.ts";
import { cliGrantRenewCommand } from "./cli-grant-command.ts";
import { helloPublicKey } from "./cli-device.ts";

// RequestSignAsync 签的是挑战原字节。只认服务端已登记的公钥，错误不回显密钥或签名。
function verified({ bytes, publicKey }: RenewalMaterial, signature: Buffer) {
  if (!publicKey) return false;
  try {
    return verify(
      "sha256",
      bytes,
      { key: helloPublicKey(publicKey), padding: constants.RSA_PKCS1_PADDING },
      signature
    );
  } catch {
    return false;
  }
}

export function createRenewalService(deps: CliServiceDeps) {
  async function inspect(source: CliSessionProof) {
    if (!source.channel) throw new DomainError("cli.scope_denied");
    const current = await deps.withSystemTransaction((tx) => tx.cliIdentity.inspect(source));
    if (!current) throw new DomainError("cli.grant_invalid");
    return current;
  }
  async function original(source: CliSessionProof) {
    const current = await inspect(source);
    if (!("actor" in current)) throw new DomainError("cli.grant_invalid");
    return current.actor;
  }
  return {
    async status(proof: CliSessionProof): Promise<CliRenewStatus> {
      const source = structuredClone(proof);
      const current = await inspect(source);
      if ("pendingUntil" in current)
        return { state: "pending", pending_until: current.pendingUntil.toISOString() };
      return deps.withTenantTransaction(
        current.actor,
        async (tx) => (await tx.cli.renewal.target(source)).status
      );
    },
    async challenge(proof: CliSessionProof, request: CliRenewChallengePayload): Promise<CliRenewChallenge> {
      const { source, input } = structuredClone({ source: proof, input: request });
      const actor = await original(source);
      const fresh = randomBytes(32);
      try {
        return await deps.withTenantTransaction(actor, async (tx) => {
          const value = await tx.cli.renewal.challenge(source, input, { fresh });
          return {
            challenge_id: value.challengeId,
            challenge: value.bytes.toString("base64url"),
            expires_at: value.expires.toISOString(),
            grant_expires_at: value.grantExpires.toISOString()
          };
        });
      } finally {
        fresh.fill(0);
      }
    },
    async confirm(proof: CliSessionProof, request: CliRenewConfirmPayload) {
      const source = structuredClone(proof);
      const { signature: encoded, ...input } = request;
      const actor = await original(source);
      const read = () => deps.withTenantTransaction(actor, (tx) => tx.cli.renewal.target(source));
      const { entryId, status } = await read();
      const signature = Buffer.from(encoded, "base64url");
      try {
        const command = cliGrantRenewCommand(
          {
            deviceId: source.channel?.deviceId ?? null,
            entryId,
            sessionId: source.sessionId,
            grantId: status.grant_id
          },
          input.operation_id,
          { grantId: input.grant_id, challengeId: input.challenge_id, signature }
        );
        // 先领取操作键，已经成功的操作不再查已消费的挑战。签名验证、消费和快照同一短事务。
        const result = await deps.withIdempotentUnitOfWork<CliRenewResult>(
          actor,
          {
            ...command,
            successStatus: 200,
            resourceType: status.scope === "catalog" ? "cli_catalog_grant" : "cli_grant",
            resourceIdOf: () => status.grant_id,
            toSnapshot: ({ updated, expires_at }) => ({ updated, expires_at })
          },
          async (tx) => {
            const signed = await tx.cli.renewal.challenge(source, input, { id: input.challenge_id });
            if (!verified(signed, signature)) throw new DomainError("cli.scope_denied");
            const expires = await tx.cli.renewal.consume(source, input, signed.bytes);
            return { updated: true, expires_at: expires.toISOString() };
          }
        );
        // 提交后与历史回执交付前都重新检查原授权，撤回、交接、登录失效或移除后不回成功。
        if ((await read()).status.grant_id !== status.grant_id) throw new DomainError("cli.grant_invalid");
        return result;
      } finally {
        signature.fill(0);
      }
    }
  };
}
