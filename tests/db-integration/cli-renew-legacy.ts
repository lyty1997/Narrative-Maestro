/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：隔离核对迁移前的数据库服务，绝不把已退役的动作挂回应用路由。
 */
import { createHash } from "node:crypto";
import { Hono } from "hono";
import { z } from "zod";
import {
  webSessionKey,
  cliSessionProof,
  type CliChannel,
  type CliSessionProof
} from "@narrative-maestro/core";
import {
  CliRenewChallengePayloadSchema,
  CliRenewConfirmPayloadSchema,
  CliRenewStatusPayloadSchema,
  createUuidV7
} from "@narrative-maestro/shared";
import { createRenewalService } from "../../packages/core/src/services/cli-renewal.ts";
import { checkChannel } from "../../packages/core/src/repositories/pg/cli-channel.ts";
import { requestContext } from "../../apps/api/src/middleware/request-context.ts";
import { onError } from "../../apps/api/src/middleware/error-handler.ts";
import { ok, replayResponse } from "../../apps/api/src/lib/response.ts";
import { AppError } from "../../apps/api/src/lib/app-error.ts";
import type { AppEnv } from "../../apps/api/src/types.ts";
import type { CliAuthor, CliFixture } from "./cli-fixture.ts";

// 0052 后只有旧书目需要从保留的 0043 函数读回原主体。仅在测试库对照
// 0049 的登记条件，不替换库函数、角色或真实 API 的身份读取器。
async function archivedActor(f: CliFixture, source: CliSessionProof) {
  const { channel } = source;
  if (!channel || source.shared) return null;
  const [row] = await f.admin`SELECT p.entry_id,p.assistant,g.tenant_id,g.user_id
 FROM cli_pair_sessions p JOIN cli_devices d ON d.id=p.device_id
 JOIN cli_catalog_grants c ON c.pair_session_id=p.id AND c.pair_code=p.pair_code
 JOIN cli_issued_principal_legacy(p.pair_code) g ON g.tenant_id=c.tenant_id AND g.user_id=c.user_id
 WHERE p.protocol=2 AND p.id=${source.sessionId} AND p.device_id=${channel.deviceId}
 AND p.pair_code=${source.pairCode} AND p.proof_digest=${source.proofDigest}
 AND p.bound_at IS NOT NULL AND p.ended_at IS NULL AND d.disabled_at IS NULL`;
  if (!row || !checkChannel(source, row)) return null;
  return { actor: { tenantId: z.uuid().parse(row["tenant_id"]), userId: z.uuid().parse(row["user_id"]) } };
}

// 只在内存中重放旧帧，成功、幂等冲突和数据库异常沿用实际的服务与封套。
export function legacyRenewal(f: CliFixture, channel: NonNullable<CliChannel>, catalog: boolean) {
  const service = catalog
    ? createRenewalService({
        ...f.cliDeps,
        withSystemTransaction: (fn) =>
          f.cliDeps.withSystemTransaction((tx) => {
            const identity = tx.cliIdentity;
            const inspect = (source: CliSessionProof) => archivedActor(f, source);
            return fn({
              ...tx,
              cliIdentity: Object.assign(Object.create(identity) as typeof identity, { inspect })
            });
          })
      })
    : f.cliService.renewal;
  const app = new Hono<AppEnv>();
  app.use("*", requestContext);
  app.onError(onError);
  app.post("/", async (c) => {
    const frame = z
      .strictObject({
        v: z.literal(2),
        session_id: z.uuidv7(),
        proof: z.string(),
        op: z.string(),
        payload: z.unknown()
      })
      .parse(await c.req.json<unknown>());
    const source = cliSessionProof(channel, frame.session_id, frame.proof);
    if (frame.op === "status" && CliRenewStatusPayloadSchema.safeParse(frame.payload).success)
      return ok(c, await service.status(source));
    if (frame.op === "renew.challenge") {
      const ask = CliRenewChallengePayloadSchema.safeParse(frame.payload);
      if (ask.success) return ok(c, await service.challenge(source, ask.data));
    }
    if (frame.op === "renew.confirm") {
      const input = CliRenewConfirmPayloadSchema.safeParse(frame.payload);
      if (input.success) {
        const reply = await service.confirm(source, input.data);
        return reply.replayed
          ? replayResponse(c, reply.responseBody, reply.responseStatus)
          : ok(c, reply.result);
      }
    }
    throw new AppError("request.validation_failed");
  });
  return async (frame: object) => {
    const res = await app.request("/", { method: "POST", body: JSON.stringify(frame) });
    const body: unknown = await res.json();
    return { status: res.status, body };
  };
}

export async function legacyActivity(
  f: CliFixture,
  a: CliAuthor,
  scope: "project" | "catalog",
  grantId: string,
  idempotencyKey = "cli.grant.activity:" + createUuidV7()
) {
  const result = await f.cliService.activity(
    { tenantId: a.tenantId, userId: a.userId },
    createHash("sha256").update(webSessionKey(a.token)).digest("hex"),
    scope === "project" ? { scope, projectId: a.project, grantId } : { scope, grantId },
    { operationType: "cli.grant.activity", idempotencyKey }
  );
  return result.replayed ? result.responseBody : result.result;
}
