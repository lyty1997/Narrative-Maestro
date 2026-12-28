/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：按原站用途锁定一次性凭据并核对本人、所有权与首次设密状态。
 */
import { createHash } from "node:crypto";
import { sql } from "drizzle-orm";
import { UuidSchema } from "@narrative-maestro/shared";
import type { DbTransaction } from "../../db/transaction.ts";
import type { UserId } from "../../context.ts";
import type { OriginInput } from "../../services/origin-auth.ts";
import { derivePassword, verifyAuthor } from "../../services/web-author.ts";

export async function authenticateOrigin(
  tx: DbTransaction,
  input: OriginInput,
  newUser: UserId,
  newSpace: string,
  admin?: string
): Promise<UserId | null> {
  const { email, password } = input;
  if (!("invite_code" in input) && !("activation_code" in input)) {
    const [row] = await tx.execute(sql`SELECT u.id, o.salt, o.password_digest FROM public.users u
      JOIN public.origin_credentials o ON o.user_id=u.id
      JOIN public.tenant_members m ON m.user_id=u.id AND m.tenant_id=o.owner_space
      JOIN public.tenants t ON t.id=o.owner_space AND t.owner_user_id=u.id
      WHERE u.email=${email} AND m.role='owner' FOR SHARE OF u,m,t`);
    const valid = await verifyAuthor(
      { email, password },
      row
        ? {
            salt: String(row["salt"]),
            digest: String(row["password_digest"]),
            setup: null
          }
        : undefined
    );
    return row && valid ? UuidSchema.parse(row["id"]) : null;
  }
  const signup = "invite_code" in input;
  const digest = createHash("sha256")
    .update(signup ? input.invite_code : input.activation_code, "ascii")
    .digest("hex");
  // 耗时计算在行锁之前完成。取锁后按数据库时间再判定，失败不消耗凭据。
  const proof = await derivePassword(password);
  const [ticket] = await tx.execute(sql`SELECT target_user,target_space FROM public.invite_codes
    WHERE digest=${digest} AND email=${email} AND purpose=${signup ? "register" : "activate"}
    AND used_at IS NULL AND expires_at>clock_timestamp() FOR UPDATE`);
  if (!ticket) return null;
  let user = newUser,
    space = newSpace;
  if (signup) {
    const inserted = await tx.execute(sql`INSERT INTO public.users(id,email) VALUES (${user},${email})
      ON CONFLICT(email) DO NOTHING RETURNING id`);
    if (!inserted.length) return null;
  } else {
    user = UuidSchema.parse(ticket["target_user"]);
    space = UuidSchema.parse(ticket["target_space"]);
    if (admin !== user + ":" + space) return null;
    const match =
      await tx.execute(sql`SELECT u.id FROM public.users u JOIN public.tenant_members m ON m.user_id=u.id
      JOIN public.tenants t ON t.id=m.tenant_id WHERE u.id=${user} AND u.email=${email}
      AND m.tenant_id=${space} AND t.owner_user_id=u.id AND m.role='owner'
      AND NOT EXISTS(SELECT FROM public.origin_credentials WHERE user_id=u.id) FOR SHARE OF u,m,t`);
    if (!match.length) return null;
  }
  const consumed =
    await tx.execute(sql`UPDATE public.invite_codes SET used_by=${user},used_at=clock_timestamp()
    WHERE digest=${digest} AND used_at IS NULL AND expires_at>clock_timestamp() RETURNING used_by`);
  if (!consumed.length) throw new ExpiredInvitation();
  await tx.execute(sql`INSERT INTO public.origin_credentials(user_id,owner_space,salt,password_digest)
    VALUES(${user},${space},${proof.salt},${proof.digest})`);
  return user;
}

// 必须退出整个事务，以免锁等待期间到期却遗留已插入的新账号。
export class ExpiredInvitation extends Error {}
