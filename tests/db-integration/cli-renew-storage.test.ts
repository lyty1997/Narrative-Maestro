/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在隔离库模拟更新行数正常但原值未变，核对续期、挑战和回执的共同提交边界。
 */

import { afterAll, beforeAll, expect, it } from "vitest";
import { openCliFixture, type CliFixture } from "./cli-fixture.ts";
import { setup, result, receipt } from "./cli-renew-fixture.ts";

let f: CliFixture;
beforeAll(async () => {
  f = await openCliFixture();
});
afterAll(async () => {
  await f.close();
});

for (const scope of ["project", "catalog"] as const) {
  it.each(["challenge", "grant"] as const)(
    scope + " 写入 %s 时数据库保留旧值，整笔回退，原签名只在恢复后生效一次",
    async (part) => {
      const g = await setup(f, scope);
      await g.shift();
      const before = await g.state();
      const c = await g.prepare();
      const table = part === "grant" ? g.table : f.admin("cli_renewal_challenges");
      // 返回旧记录依然会有更新行数。确认服务必须检查最终字段，不能误发成功回执。
      await f.admin`CREATE FUNCTION public.test_keep_original() RETURNS trigger LANGUAGE plpgsql
        SET search_path=pg_catalog,pg_temp AS $fn$ BEGIN RETURN OLD; END $fn$`;
      await f.admin`CREATE TRIGGER test_keep_original BEFORE UPDATE ON ${table}
         FOR EACH ROW EXECUTE FUNCTION public.test_keep_original()`;
      try {
        const reply = await c.finish();
        expect(reply.status).toBe(500);
        for (const text of [c.payload.signature, c.challenge.challenge, "test_keep_original"])
          expect(JSON.stringify(reply.body).includes(text)).toBe(false);
        expect(await g.state()).toEqual(before);
        const [row] =
          await f.admin`SELECT consumed_at IS NULL AS unused,challenge<>decode(repeat('00',32),'hex') AS retained,
       NOT EXISTS(SELECT FROM idempotency_keys WHERE tenant_id=${g.a.tenantId} AND operation_type='cli.grant.renew' AND response_status=200) AS no_success
       FROM cli_renewal_challenges WHERE id=${c.payload.challenge_id}`;
        expect(row).toEqual({ unused: true, retained: true, no_success: true });
      } finally {
        await f.admin`DROP TRIGGER test_keep_original ON ${table}`;
        await f.admin`DROP FUNCTION public.test_keep_original()`;
      }
      const ack = result(await c.finish(), receipt);
      expect(ack.expires_at).toBe(new Date((await g.state()).deadline).toISOString());
      expect(result(await c.finish(), receipt)).toEqual(ack);
    }
  );
}
