/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：从原网页登录或受信委托派生授权写入的操作键和请求摘要。
 */

import { createHash } from "node:crypto";
import { CliOperationIdSchema, UuidSchema } from "@narrative-maestro/shared";
import { z } from "zod";
import type { CommandContext } from "../context.ts";
import { DomainError } from "../errors.ts";
import { computeRequestHash } from "./request-hash.ts";

const Id = UuidSchema.toLowerCase();
const ActivityTarget = z.discriminatedUnion("scope", [
  z.strictObject({ scope: z.literal("project"), projectId: Id, grantId: Id }),
  z.strictObject({ scope: z.literal("catalog"), grantId: Id })
]);
export type CliActivityTarget = z.infer<typeof ActivityTarget>;

// 四项均由服务端查到的原委托提供。本机委托可以退出，没有用于本人确认的登记设备。
const Binding = z.strictObject({
  deviceId: Id.nullable(),
  entryId: Id.nullable(),
  sessionId: CliOperationIdSchema,
  grantId: Id
});
export type CliGrantBinding = z.infer<typeof Binding>;
const Confirmation = z.strictObject({
  grantId: Id,
  challengeId: Id,
  signature: z.instanceof(Uint8Array).refine((bytes) => bytes.byteLength > 0)
});

type GrantOperation = "cli.grant.activity" | "cli.grant.renew" | "cli.grant.end";
function command(
  operationType: GrantOperation,
  operationId: string,
  input: unknown
): CommandContext & { readonly requestHash: string } {
  const id = CliOperationIdSchema.safeParse(operationId);
  if (!id.success) throw new DomainError("request.invalid_idempotency_key");
  return {
    operationType,
    idempotencyKey: operationType + ":" + id.data,
    requestHash: computeRequestHash(operationType, input)
  };
}

export function cliGrantActivityCommand(
  context: CommandContext,
  sessionDigest: string,
  target: CliActivityTarget
) {
  const op = "cli.grant.activity";
  const prefix = op + ":";
  if (context.operationType !== op || !context.idempotencyKey.startsWith(prefix)) {
    throw new DomainError("request.invalid_idempotency_key");
  }
  const parsed = ActivityTarget.safeParse(target);
  if (!parsed.success || !/^[0-9a-f]{64}$/u.test(sessionDigest))
    throw new DomainError("request.validation_failed");
  return command(op, context.idempotencyKey.slice(prefix.length), { sessionDigest, ...parsed.data });
}

export function cliGrantEndCommand(binding: CliGrantBinding, operationId: string) {
  const bound = Binding.safeParse(binding);
  if (!bound.success) throw new DomainError("cli.grant_invalid");
  return command("cli.grant.end", operationId, bound.data);
}

/** 调用方另行校验专用通道、一次性挑战和本人签名。签名字节不进入快照或诊断。 */
export function cliGrantRenewCommand(
  binding: CliGrantBinding,
  operationId: string,
  input: z.infer<typeof Confirmation>
) {
  const bound = Binding.safeParse(binding);
  const confirm = Confirmation.safeParse(input);
  if (!bound.success) throw new DomainError("cli.grant_invalid");
  if (!confirm.success) throw new DomainError("request.validation_failed");
  if (!bound.data.deviceId || bound.data.grantId !== confirm.data.grantId)
    throw new DomainError("cli.scope_denied");
  const signatureDigest = createHash("sha256").update(confirm.data.signature).digest("hex");
  return command("cli.grant.renew", operationId, {
    ...bound.data,
    challengeId: confirm.data.challengeId,
    signatureDigest
  });
}
