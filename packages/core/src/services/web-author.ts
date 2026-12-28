/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：只认证受限通道已核实的已有作者。凭据核验与单次设密使用独立的随机盐。
 */

import crypto, { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { z } from "zod";

export const webAuthorInput = z.strictObject({
  email: z.email().max(254),
  password: z
    .string()
    .max(256)
    .refine((s) => !/\p{Cs}/u.test(s) && Array.from(s).length >= 15 && Array.from(s).length <= 128),
  setup_code: z
    .string()
    .regex(/^[A-Za-z0-9_-]{22}$/u)
    .optional()
});
export type AuthorInput = z.infer<typeof webAuthorInput>;
export interface SetupOwner {
  account: string;
  tenant: string;
}
export interface SetupStatus {
  state: "unset" | "expired" | "pending" | "configured";
  version: string | null;
  expires_at: string | null;
}
export interface AuthorBinding {
  account: string;
  tenant: string;
  device: string;
  fingerprint: string;
}
export interface PasswordRecord {
  setup: string | null;
  salt: string | null;
  digest: string | null;
}
export function webSessionKey(token: string) {
  if (token.startsWith("wb:")) throw Error("invalid session");
  return token.startsWith("wm.") ? "wb:" + createHash("sha256").update(token).digest("hex") : token;
}
export async function derivePassword(password: string, salt = randomBytes(16).toString("hex")) {
  const message = Buffer.from(password);
  try {
    const value = await new Promise<Buffer>((resolve, reject) => {
      crypto.argon2(
        "argon2id",
        { message, nonce: Buffer.from(salt, "hex"), memory: 19456, passes: 2, parallelism: 1, tagLength: 32 },
        (error, out) => {
          if (error) reject(error);
          else resolve(out);
        }
      );
    });
    return { salt, digest: value.toString("hex") };
  } finally {
    message.fill(0);
  }
}

export async function verifyAuthor(input: AuthorInput, row: PasswordRecord | undefined) {
  const proof = await derivePassword(input.password, row?.salt ?? undefined);
  if (input.setup_code !== undefined) {
    const check = createHash("sha256").update(input.setup_code, "ascii").digest();
    if (!row?.setup || !timingSafeEqual(check, Buffer.from(row.setup, "hex"))) return;
    return proof;
  }
  if (!row?.digest || !timingSafeEqual(Buffer.from(proof.digest, "hex"), Buffer.from(row.digest, "hex")))
    return;
  return proof;
}
