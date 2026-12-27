/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：将本人确认限制在原委托和单次挑战内，不向存储层传入签名或客户时间。
 */

import type { CliRenewActive, CliRenewChallengePayload } from "@narrative-maestro/shared";
import type { CliSessionProof } from "./cli-pair.ts";

export interface RenewalTarget {
  readonly entryId: string | null;
  readonly status: CliRenewActive;
}

export interface RenewalMaterial {
  readonly challengeId: string;
  readonly bytes: Buffer;
  readonly expires: Date;
  readonly grantExpires: Date;
  readonly publicKey: string | null;
}

export type RenewalRef = CliRenewChallengePayload & { readonly challenge_id: string };

export interface CliRenewalRepository {
  target(source: CliSessionProof): Promise<RenewalTarget>;
  challenge(
    source: CliSessionProof,
    input: CliRenewChallengePayload,
    request: { fresh: Buffer } | { id: string }
  ): Promise<RenewalMaterial>;
  consume(source: CliSessionProof, input: RenewalRef, bytes: Buffer): Promise<Date>;
}
