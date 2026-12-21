/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在真实幂等表核对原键重放、换登录和委托错配，业务回调只累计次数。
 */

import { createHash } from "node:crypto";
import { it, expect, vi } from "vitest";
import { createIdempotentUnitOfWork, IdempotencyConflictError } from "@narrative-maestro/core";
import { createUuidV7 } from "@narrative-maestro/shared";
import {
  cliGrantActivityCommand,
  cliGrantEndCommand,
  cliGrantRenewCommand
} from "../../packages/core/src/services/cli-grant-command.ts";
import { openAuthorFixture } from "./author-fixture.ts";
import { openCliFixture, pairing } from "./cli-fixture.ts";

it("原 CLI 和登录的只读入口不能携带受限操作键", async () => {
  const f = await openCliFixture();
  try {
    const author = await f.author(),
      pair = pairing();
    const issued = await f.web(
      author,
      author.grants,
      { pair_code: pair.code, question: "翻阅", materials: [], allow: [] },
      "cli.grant.create:" + createUuidV7()
    );
    expect(issued.status).toBe(201);
    expect((await f.cli(pair.secret)).status).toBe(200);
    for (const op of ["cli.grant.activity", "cli.grant.end", "cli.grant.renew"]) {
      const key = op + ":" + createUuidV7();
      for (const result of [
        await f.cli(pair.secret, "status", undefined, key),
        await f.web(author, author.grants, undefined, key),
        await f.web(author, "/api/auth/csrf", undefined, key)
      ]) {
        expect(result.status).toBe(400);
        expect(result.body).toMatchObject({ error_code: "request.invalid_idempotency_key" });
      }
    }
    expect((await f.cli(pair.secret)).status).toBe(200);
  } finally {
    await f.close();
  }
});

function digest(cookie: string) {
  const token = /^nm\.session=([^;]+)/u.exec(cookie)?.[1];
  if (!token) throw new Error("没有隔离样书登录");
  return createHash("sha256").update(token).digest("hex");
}

it("同号三种操作各执行一次，切换登录、作品或助手入口不返旧快照", async () => {
  const f = await openAuthorFixture();
  try {
    const a = await f.author();
    const { withIdempotentUnitOfWork } = createIdempotentUnitOfWork({ withTenantTransaction: f.tx });
    const count = vi.fn(() => Promise.resolve({ ok: true }));
    const execute = (cmd: ReturnType<typeof cliGrantActivityCommand>) =>
      withIdempotentUnitOfWork(
        a,
        {
          ...cmd,
          successStatus: 200,
          resourceType: "cli_grant",
          resourceIdOf: () => grantId,
          toSnapshot: () => ({ ok: true })
        },
        count
      );
    const grantId = createUuidV7(),
      id = createUuidV7();
    const page = { operationType: "cli.grant.activity", idempotencyKey: "cli.grant.activity:" + id } as const;
    const target = { scope: "project", projectId: a.project, grantId } as const;
    const binding = { grantId, deviceId: createUuidV7(), sessionId: createUuidV7(), entryId: createUuidV7() };
    const confirmation = {
      grantId,
      challengeId: createUuidV7(),
      signature: Buffer.from("fixture-signature")
    };
    const original = digest(a.cookie);
    const commands = [
      cliGrantActivityCommand(page, original, target),
      cliGrantEndCommand(binding, id),
      cliGrantRenewCommand(binding, id, confirmation)
    ];
    for (const cmd of commands) {
      expect((await execute(cmd)).replayed).toBe(false);
      expect(await execute(cmd)).toEqual({ replayed: true, responseStatus: 200, responseBody: { ok: true } });
    }
    const other = { ...binding, entryId: createUuidV7() };
    for (const cmd of [
      cliGrantActivityCommand(page, original, { ...target, projectId: createUuidV7() }),
      cliGrantEndCommand(other, id),
      cliGrantRenewCommand(other, id, confirmation),
      cliGrantActivityCommand(page, digest((await f.relogin(a)).cookie), target)
    ]) {
      await expect(execute(cmd)).rejects.toBeInstanceOf(IdempotencyConflictError);
    }
    expect(count).toHaveBeenCalledTimes(3);
    const rows =
      await f.sql`SELECT operation_type,request_hash,response_body,operation_context FROM idempotency_keys
    WHERE tenant_id=${a.tenantId} AND user_id=${a.userId} AND resource_id=${grantId}`;
    expect(rows).toHaveLength(3);
    for (const cmd of commands)
      expect(rows).toContainEqual({
        operation_type: cmd.operationType,
        operation_context: null,
        response_body: { ok: true },
        request_hash: cmd.requestHash
      });
    expect(JSON.stringify(rows)).not.toContain(original);
    expect(JSON.stringify(rows)).not.toContain("fixture-signature");
  } finally {
    await f.close();
  }
});
