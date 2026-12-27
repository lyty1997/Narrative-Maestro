/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：仅挂载幂等校验器，检验网页、协作命令、本人确认三处入口隔离及旧键兼容。
 */

import { Readable } from "node:stream";
import { Hono } from "hono";
import { expect, it } from "vitest";
import { createUuidV7, type OperationType } from "@narrative-maestro/shared";
import { requireCommandContext } from "../../apps/api/src/lib/idempotency.ts";
import { AppError } from "../../apps/api/src/lib/app-error.ts";
import type { AppEnv } from "../../apps/api/src/types.ts";
import { commands } from "../../scripts/maestro/commands.ts";
import { lines } from "../../scripts/maestro/input.ts";

const activity = "cli.grant.activity";
const path = "/api/v1/cli-grant-activity";
const id = "018ffbda-aaaa-7cab-8def-123456abcdef";
const oldId = "018ffbda-aaaa-4cab-8def-123456abcdef";
const key = activity + ":" + id;
async function at(operation: OperationType, header?: string, url = path, method = "POST") {
  const app = new Hono<AppEnv>();
  app.all("*", (c) => c.json(requireCommandContext(c, operation)));
  app.onError((e, c) => {
    if (!(e instanceof AppError)) throw e;
    return c.text(e.code, 400);
  });
  const res = await app.request(url, {
    method,
    headers: header === undefined ? {} : { "Idempotency-Key": header }
  });
  return res.ok ? ((await res.json()) as unknown) : res.text();
}

it("仅允许网页在指定的 POST 提交原活动键，旧操作沿用 UUID 格式", async () => {
  const valid = { operationType: activity, idempotencyKey: key };
  expect(await at(activity, key)).toEqual(valid);
  expect(await at(activity, activity + ":" + id.toUpperCase())).toEqual(valid);
  expect(
    await at("cli.grant.revoke", "cli.grant.revoke:" + oldId, "/api/v1/projects/" + id + "/cli-grants")
  ).toEqual({
    operationType: "cli.grant.revoke",
    idempotencyKey: "cli.grant.revoke:" + oldId
  });
  expect(await at(activity)).toBe("request.idempotency_required");
  for (const invalid of ["", activity + ":" + oldId, key + ":x", id, "cli.grant.activity.renew:" + id]) {
    expect(await at(activity, invalid)).toBe("request.invalid_idempotency_key");
  }
  expect(await at(activity, key, path, "GET")).toBe("request.invalid_idempotency_key");
  expect(await at(activity, key, path + "?time=1")).toBe("request.invalid_idempotency_key");
  expect(await at(activity, key, path.replace("cli-", "%63li-"))).toBe("request.invalid_idempotency_key");
  expect(await at(activity, key + ", cli.grant.end:" + id)).toBe("request.invalid_idempotency_key");
  expect(await at(activity, key, path + "/")).toBe("request.invalid_idempotency_key");
  expect(await at("project.create", "project.create:" + id)).toBe("request.invalid_idempotency_key");
  expect(await at(activity, key, "/api/cli/v1/session")).toBe("request.invalid_idempotency_key");
  expect(await at("cli.director.chat", key, "/api/cli/v1/director/turns")).toBe(
    "request.invalid_idempotency_key"
  );
});

it("普通 HTTP 不能领取设备通道的写键，三种前缀彼此不可混用", async () => {
  for (const op of [activity, "cli.grant.renew", "cli.grant.end"] as const) {
    for (const prefix of [activity, "cli.grant.renew", "cli.grant.end"]) {
      if (op === activity && op === prefix) continue;
      expect(await at(op, prefix + ":" + id)).toBe("request.invalid_idempotency_key");
    }
  }
});

it("旧前台不能上报活动、提交本人确认或越过原委托退出", async () => {
  const inputs = [
    activity,
    "cli.grant.renew",
    "cli.grant.end",
    "renew.confirm",
    "renew.challenge",
    "auth.logout"
  ].map((op) => JSON.stringify({ op, operation_id: createUuidV7() }));
  const output = [];
  for await (const entry of commands(lines(Readable.from([Buffer.from(inputs.join("\n") + "\n")])), null))
    output.push(entry);
  expect(output).toEqual(inputs.map(() => ({ error_code: "request.validation_failed" })));
});
