/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：固定原操作号，单独改动每项服务端身份和输入，验证授权摘要及错误脱敏。
 */

import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { createUuidV7 } from "@narrative-maestro/shared";
import {
  cliGrantActivityCommand,
  cliGrantEndCommand,
  cliGrantRenewCommand
} from "../../packages/core/src/services/cli-grant-command.ts";
import { computeRequestHash } from "../../packages/core/src/services/request-hash.ts";

const id = createUuidV7(),
  grantId = createUuidV7(),
  projectId = createUuidV7();
const sessionDigest = "a".repeat(64);
const target = { scope: "project", grantId, projectId } as const;
const context = { operationType: "cli.grant.activity", idempotencyKey: "cli.grant.activity:" + id } as const;
const binding = { deviceId: createUuidV7(), entryId: createUuidV7(), sessionId: createUuidV7(), grantId };
const confirm = { grantId, challengeId: createUuidV7(), signature: Buffer.from("fixture-signature") };

it("活动只用原登录摘要、范围及一份授权，同号同参规范化后相同", () => {
  const first = cliGrantActivityCommand(context, sessionDigest, target);
  expect(first).toEqual({
    ...context,
    requestHash: computeRequestHash(context.operationType, { sessionDigest, ...target })
  });
  expect(
    cliGrantActivityCommand(context, sessionDigest, { ...target, projectId: projectId.toUpperCase() })
  ).toEqual(first);
  for (const next of [
    cliGrantActivityCommand(context, "b".repeat(64), target),
    cliGrantActivityCommand(context, sessionDigest, { scope: "catalog", grantId }),
    cliGrantActivityCommand(context, sessionDigest, { ...target, projectId: createUuidV7() }),
    cliGrantActivityCommand(context, sessionDigest, { ...target, grantId: createUuidV7() })
  ]) {
    expect(next.idempotencyKey).toBe(first.idempotencyKey);
    expect(next.requestHash).not.toBe(first.requestHash);
  }
  const mixed = { ...target, at: "private" };
  expect(() => cliGrantActivityCommand(context, sessionDigest, mixed)).toThrow("request.validation_failed");
  expect(() => cliGrantActivityCommand(context, "raw-secret", target)).toThrow("request.validation_failed");
});
it("设备、入口、委托和授权全部绑定，确认另核对挑战与签名字节摘要", () => {
  const end = cliGrantEndCommand(binding, id);
  const renew = cliGrantRenewCommand(binding, id, confirm);
  expect(end).toEqual({
    operationType: "cli.grant.end",
    idempotencyKey: "cli.grant.end:" + id,
    requestHash: computeRequestHash("cli.grant.end", binding)
  });
  expect(renew).toEqual({
    operationType: "cli.grant.renew",
    idempotencyKey: "cli.grant.renew:" + id,
    requestHash: computeRequestHash("cli.grant.renew", {
      ...binding,
      challengeId: confirm.challengeId,
      signatureDigest: createHash("sha256").update(confirm.signature).digest("hex")
    })
  });
  expect(
    cliGrantRenewCommand(binding, id.toUpperCase(), {
      ...confirm,
      signature: Uint8Array.from(confirm.signature)
    })
  ).toEqual(renew);
  for (const field of ["deviceId", "entryId", "sessionId", "grantId"] as const) {
    const next = { ...binding, [field]: createUuidV7() };
    expect(cliGrantEndCommand(next, id).requestHash).not.toBe(end.requestHash);
    expect(cliGrantRenewCommand(next, id, { ...confirm, grantId: next.grantId }).requestHash).not.toBe(
      renew.requestHash
    );
  }
  for (const input of [
    { ...confirm, signature: Uint8Array.of(1) },
    { ...confirm, challengeId: createUuidV7() }
  ]) {
    expect(cliGrantRenewCommand(binding, id, input).requestHash).not.toBe(renew.requestHash);
  }
  const local = { ...binding, deviceId: null };
  expect(cliGrantEndCommand(local, id).requestHash).not.toBe(end.requestHash);
  expect(() => cliGrantRenewCommand(local, id, confirm)).toThrow("cli.scope_denied");
  expect(() => cliGrantRenewCommand(binding, id, { ...confirm, grantId: createUuidV7() })).toThrow(
    "cli.scope_denied"
  );
  expect(() => cliGrantRenewCommand(binding, id, { ...confirm, signature: new Uint8Array() })).toThrow(
    "request.validation_failed"
  );
});
it("三个入口拒绝错用前缀或跳过 UUIDv7 校验", () => {
  for (const op of ["cli.grant.end", "cli.grant.renew"] as const) {
    expect(() => cliGrantActivityCommand({ ...context, operationType: op }, sessionDigest, target)).toThrow(
      "request.invalid_idempotency_key"
    );
    expect(() =>
      cliGrantActivityCommand({ ...context, idempotencyKey: op + ":" + id }, sessionDigest, target)
    ).toThrow("request.invalid_idempotency_key");
  }
  for (const invalid of [
    "",
    "018ffbda-aaaa-4cab-8def-123456abcdef",
    context.idempotencyKey,
    "cli.grant.end:" + id,
    "cli.grant.renew:" + id
  ]) {
    expect(() =>
      cliGrantActivityCommand(
        { ...context, idempotencyKey: context.operationType + ":" + invalid },
        sessionDigest,
        target
      )
    ).toThrow("request.invalid_idempotency_key");
    expect(() => cliGrantEndCommand(binding, invalid)).toThrow("request.invalid_idempotency_key");
    expect(() => cliGrantRenewCommand(binding, invalid, confirm)).toThrow("request.invalid_idempotency_key");
  }
});
