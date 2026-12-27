/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：用原登记身份、网页作者和隔离数据库平移两种授权，标准测试密钥只用于服务端验签。
 */

import { generateKeyPairSync, sign } from "node:crypto";
import { expect } from "vitest";
import { z } from "zod";
import { createUuidV7 as uuid, CLI_GRANT_ACTIVITY_PATH } from "@narrative-maestro/shared";
import { catalogKey, grantKey, entry, device, trusted } from "./cli-session-fixture.ts";
import { legacyCatalog } from "./cli-legacy-catalog.ts";
import { legacyActivity, legacyRenewal } from "./cli-renew-legacy.ts";
import type { CliFixture, CliAuthor } from "./cli-fixture.ts";

// 隔离签名只检验服务端与协议，不能当作 Windows Hello 验收。
export function testSigner() {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  return {
    publicKey: publicKey.export({ type: "spki", format: "der" }).toString("base64url"),
    sign: (value: string) => sign("sha256", Buffer.from(value, "base64url"), privateKey).toString("base64url")
  };
}
export const denied = { status: 403, body: { error_code: "cli.scope_denied" } };
export const invalid = { status: 401, body: { error_code: "cli.grant_invalid" } };
export const probe = { for_renewal: true } as const;
export const Challenge = z.strictObject({
  challenge_id: z.uuid(),
  challenge: z.base64url().length(43),
  expires_at: z.iso.datetime(),
  grant_expires_at: z.iso.datetime()
});
export const receipt = z.strictObject({ updated: z.literal(true), expires_at: z.iso.datetime() });
export function result<T>(res: { status: number; body: unknown }, check: z.ZodType<T>) {
  expect(res.status).toBe(200);
  return z.object({ data: check }).parse(res.body).data;
}
export async function setup(
  f: CliFixture,
  scope: "project" | "catalog",
  opts: { author?: CliAuthor; hello?: boolean; mode?: "foreground" | "independent"; prior?: string } = {}
) {
  const a = opts.author ?? (await f.author());
  const p = entry("antigravity", opts.mode ?? "independent");
  const channel = await device(f, "续期测试", p);
  const signer = testSigner();
  if (opts.hello !== false)
    await f.admin`UPDATE cli_devices SET hello_public_key=${signer.publicKey} WHERE id=${channel.deviceId}`;
  const live = trusted(f, channel);
  expect((await live(p.begin)).status).toBe(201);
  const catalog = scope === "catalog";
  const original = legacyRenewal(f, channel, false);
  expect((await live(p.frame("status", probe))).status).toBe(400);
  const pending = await original(p.frame("status", probe));
  const grants = catalog ? "/api/v1/cli-catalog-grants" : a.grants;
  const response = catalog
    ? await legacyCatalog(
        f,
        a,
        { pair_code: p.code, session_id: p.identity.session_id, project_ids: [a.project] },
        catalogKey()
      )
    : await f.web(a, grants, { ...p.grant, expected_grant_id: opts.prior ?? null }, grantKey());
  expect(response.status).toBe(201);
  const { grant_id } = z.object({ data: z.object({ grant_id: z.uuid() }) }).parse(response.body).data;
  // 已消费的旧书目在当前身份解析器上必须失效。单独重放旧服务的迁移前行为。
  if (catalog) expect(await original(p.frame("status", probe))).toMatchObject(invalid);
  const historical = catalog ? legacyRenewal(f, channel, true) : original;
  const status = () => historical(p.frame("status", probe));
  const ask = (operation_id = uuid()) => historical(p.frame("renew.challenge", { grant_id, operation_id }));
  const confirm = (input: object) => historical(p.frame("renew.confirm", input));
  const prepare = async (operation_id = uuid()) => {
    const challenge = result(await ask(operation_id), Challenge);
    const payload = {
      grant_id,
      operation_id,
      challenge_id: challenge.challenge_id,
      signature: signer.sign(challenge.challenge)
    };
    return { challenge, payload, finish: () => confirm(payload) };
  };
  return {
    a,
    p,
    historical,
    live,
    legacyTouch: () => legacyActivity(f, a, scope, grant_id),
    ...grantClock(f, scope, grant_id),
    channel,
    signer,
    pending,
    grant_id,
    status,
    ask,
    prepare,
    confirm,
    touch: () =>
      f.web(
        a,
        CLI_GRANT_ACTIVITY_PATH,
        catalog ? { scope, grant_id } : { scope, grant_id, project_id: a.project },
        "cli.grant.activity:" + uuid()
      ),
    revoke: () =>
      f.web(
        a,
        grants + "/" + grant_id + "/revoke",
        {},
        (catalog ? "cli.catalog.revoke:" : "cli.grant.revoke:") + uuid()
      )
  };
}

export function grantClock(f: CliFixture, scope: "project" | "catalog", grant_id: string) {
  const table = f.admin(scope === "catalog" ? "cli_catalog_grants" : "cli_grants");
  return {
    table,
    shift: async (minutes = 55) => {
      await f.admin`UPDATE ${table} SET created_at=created_at-${minutes}*interval '1 minute',
     last_author_activity_at=last_author_activity_at-${minutes}*interval '1 minute',
     expires_at=expires_at-${minutes}*interval '1 minute' WHERE id=${grant_id}`;
    },
    state: async () => {
      const [row] = await f.admin`SELECT last_author_activity_at::text AS last,expires_at::text AS deadline,
   expires_at=last_author_activity_at+interval '60 minutes' AS full,
   extract(epoch FROM last_author_activity_at-created_at)::int AS advance
   FROM ${table} WHERE id=${grant_id}`;
      return z
        .object({ last: z.string(), deadline: z.string(), full: z.boolean(), advance: z.number() })
        .parse(row);
    }
  };
}
