/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在作者事务内复核原委托、领取短时挑战或完成服务端已核验的确认。
 */

import { sql } from "drizzle-orm";
import { z } from "zod";
import { CliRenewActiveSchema, UuidSchema, type CliRenewChallengePayload } from "@narrative-maestro/shared";
import type { DbTransaction } from "../../db/transaction.ts";
import { DomainError } from "../../errors.ts";
import { checkChannel, useShared } from "./cli-channel.ts";
import type { CliSessionProof } from "../cli-pair.ts";
import type { CliRenewalRepository, RenewalRef, RenewalTarget, RenewalMaterial } from "../cli-renewal.ts";

const instant = z.union([z.string(), z.date()]).pipe(z.coerce.date());
function proof(source: CliSessionProof) {
  const channel = source.channel;
  if (!channel) throw new DomainError("cli.scope_denied");
  return sql`${source.sessionId}::uuid,${channel.deviceId}::uuid,${source.pairCode},${source.proofDigest}`;
}
export class PgCliRenewalRepository implements CliRenewalRepository {
  constructor(private readonly tx: DbTransaction) {}
  async target(source: CliSessionProof): Promise<RenewalTarget> {
    await useShared(this.tx, source);
    const [r] = await this.tx.execute(sql`SELECT * FROM public.cli_renewal_status(${proof(source)})`);
    if (!r || !checkChannel(source, r)) throw new DomainError("cli.grant_invalid");
    const status = CliRenewActiveSchema.parse({
      scope: r["scope"],
      grant_id: r["grant_id"],
      expires_at: instant.parse(r["deadline"]).toISOString(),
      binding: {
        session_id: source.sessionId,
        device_name: r["device_name"],
        ...(source.shared ? { sharing: "device" } : { assistant: r["assistant"] }),
        mode: r["mode"]
      },
      ...(r["scope"] === "project" && { title: r["title"] })
    });
    return { entryId: UuidSchema.nullable().parse(r["entry_id"]), status };
  }
  async challenge(
    source: CliSessionProof,
    input: CliRenewChallengePayload,
    request: { fresh: Buffer } | { id: string }
  ): Promise<RenewalMaterial> {
    await useShared(this.tx, source);
    const [r] = await this.tx.execute(sql`SELECT allowed,challenge_id,encode(raw_bytes,'hex') AS raw,
    challenge_until,grant_until,public_key FROM public.cli_renewal_challenge(
      ${proof(source)},${input.grant_id}::uuid,${input.operation_id}::uuid,
      ${"id" in request ? request.id : null}::uuid,decode(${"fresh" in request ? request.fresh.toString("hex") : null},'hex')
    )`);
    if (!r) throw new DomainError("cli.grant_invalid");
    if (r["allowed"] !== true) throw new DomainError("cli.scope_denied");
    return {
      challengeId: UuidSchema.parse(r["challenge_id"]),
      bytes: Buffer.from(
        z
          .string()
          .regex(/^[0-9a-f]{64}$/u)
          .parse(r["raw"]),
        "hex"
      ),
      expires: instant.parse(r["challenge_until"]),
      grantExpires: instant.parse(r["grant_until"]),
      publicKey: z.string().nullable().parse(r["public_key"])
    };
  }
  async consume(source: CliSessionProof, input: RenewalRef, bytes: Buffer): Promise<Date> {
    await useShared(this.tx, source);
    const [r] = await this.tx.execute(sql`SELECT extended_until FROM public.cli_consume_renewal(
    ${proof(source)},${input.grant_id}::uuid,${input.operation_id}::uuid,${input.challenge_id}::uuid,decode(${bytes.toString("hex")},'hex')
  )`);
    if (!r) throw new DomainError("cli.grant_invalid");
    if (r["extended_until"] === null) throw new DomainError("cli.scope_denied");
    return instant.parse(r["extended_until"]);
  }
}
