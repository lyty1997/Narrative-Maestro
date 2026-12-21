/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：划分网页活动、委托退出和设备本人确认各自允许提交的字段。
 */

import { z } from "zod";
import { DELEGATED_GRANT_OPERATIONS } from "../idempotency.ts";
import { CliOperationIdSchema } from "./cli.ts";
import { UuidSchema } from "./common.ts";

export const CLI_GRANT_ACTIVITY_PATH = "/api/v1/cli-grant-activity";

/** 读入口通常不解析写入键，也不能把携带受限键的请求误报为成功。 */
export function permitsCliGrantKey(method: string, path: string, key: string | undefined): boolean {
  if (path === CLI_GRANT_ACTIVITY_PATH || path.startsWith(CLI_GRANT_ACTIVITY_PATH + "?")) {
    return (
      method === "POST" && path === CLI_GRANT_ACTIVITY_PATH && key?.startsWith("cli.grant.activity:") === true
    );
  }
  if (key === undefined) return true;
  return key.split(",").every((part) => {
    const scope = part.trim().split(":", 1)[0];
    return scope !== "cli.grant.activity" && !DELEGATED_GRANT_OPERATIONS.some((op) => scope === op);
  });
}
const Id = UuidSchema.toLowerCase();
export const CliGrantActivitySchema = z.discriminatedUnion("scope", [
  z.strictObject({ scope: z.literal("project"), project_id: Id, grant_id: Id }),
  z.strictObject({ scope: z.literal("catalog"), grant_id: Id })
]);
export type CliGrantActivity = z.infer<typeof CliGrantActivitySchema>;
export const CliGrantActivityResultSchema = z.strictObject({ updated: z.boolean() });

// v2 帧外层已有 session_id，设备身份由受信通道认定。
export const CliGrantEndPayloadSchema = z.strictObject({ operation_id: CliOperationIdSchema });
export const CliGrantEndResultSchema = z.strictObject({ ended: z.literal(true) });
// 拒绝非零填充位，确保同一组字节只对应一种无填充 base64url 表示。
export const CliBase64UrlSchema = z
  .base64url()
  .min(1)
  .refine((text) => {
    switch (text.length % 4) {
      case 0:
        return true;
      case 2:
        return /[AQgw]$/u.test(text);
      case 3:
        return /[AEIMQUYcgkosw048]$/u.test(text);
      default:
        return false;
    }
  });
export const CliRenewConfirmPayloadSchema = z.strictObject({
  operation_id: CliOperationIdSchema,
  grant_id: Id,
  challenge_id: Id,
  signature: CliBase64UrlSchema
});
