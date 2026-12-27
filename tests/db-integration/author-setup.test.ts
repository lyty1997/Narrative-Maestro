/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证本人管理员、版本化签发、丢响应、跨空间隔离与应急终端竞争。
 */

import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { z } from "zod";
import { workbenchApi } from "@narrative-maestro/shared";
import { openCliFixture } from "./cli-fixture.ts";
const path = "/api/v1/account/author-setup";
it("仅指定原站本人可签发，双击只交付一次，补发失效且已设密不可覆盖", async () => {
  const f = await openCliFixture();
  try {
    const owner = await f.author(),
      other = await f.author();
    const app = f.setupFor(owner);
    const send = async (body?: unknown, cookie = owner.cookie, site = "same-origin") =>
      await app(
        new Request(f.origin + path, {
          method: body ? "POST" : "GET",
          headers: {
            cookie,
            origin: f.origin,
            "sec-fetch-site": site,
            "x-csrf-token": "fixture",
            "content-type": "application/json"
          },
          ...(body ? { body: JSON.stringify(body) } : {})
        })
      );
    const first = {
      expected_user_id: owner.userId,
      expected_tenant_id: owner.tenantId,
      expected_version: null
    };
    expect(workbenchApi("GET", path)).toBe(false);
    expect(workbenchApi("POST", path)).toBe(false);
    expect((await send(undefined, other.cookie)).status).toBe(404);
    expect((await send(first, owner.cookie, "cross-site")).status).toBe(403);
    expect((await send({ ...first, expected_tenant_id: other.tenantId })).status).toBe(409);
    expect(await (await send()).json()).toMatchObject({ data: { state: "unset" } });
    const results = await Promise.all([send(first), send(first)]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
    const success = results.find((r) => r.status === 201);
    expect(success?.headers.get("cache-control")).toBe("no-store");
    const schema = z.object({
      data: z.object({ version: z.uuid(), setup_code: z.string().length(22), expires_at: z.string() })
    });
    const issued = schema.parse(await success?.json()).data;
    expect(Date.parse(issued.expires_at) - Date.now()).toBeGreaterThan(29 * 60000);
    const read = await send();
    expect(await read.json()).toMatchObject({ data: { state: "pending", version: issued.version } });
    const changed = await send({ ...first, expected_version: issued.version });
    const second = schema.parse(await changed.json()).data;
    expect(second.version).not.toBe(issued.version);
    const hash = (s: string) => createHash("sha256").update(s).digest("hex");
    const old =
      await f.admin`SELECT * FROM public.issue_author_setup(${owner.tenantId},${owner.userId},${issued.version},${hash(issued.setup_code)})`;
    expect(old.length).toBe(0);
    const [check] =
      await f.admin`SELECT setup_digest=${hash(second.setup_code)} AS matches FROM web_author_credentials WHERE tenant_id=${owner.tenantId}`;
    expect(check?.["matches"]).toBe(true);
    await f.admin`UPDATE web_author_credentials SET setup_until=now(),setup_version=gen_random_uuid() WHERE tenant_id=${owner.tenantId}`;
    const expired = await send();
    const response = z
      .object({
        data: z.strictObject({ state: z.literal("expired"), version: z.uuid(), expires_at: z.string() })
      })
      .parse(await expired.json());
    await f.admin`UPDATE web_author_credentials SET setup_digest=null,setup_until=null,setup_version=null,salt=repeat('a',32),password_digest=repeat('b',64),algorithm='argon2id-v19-m19456-t2-p1' WHERE tenant_id=${owner.tenantId}`;
    expect((await send({ ...first, expected_version: response.data.version })).status).toBe(409);
    expect(await (await send()).json()).toMatchObject({ data: { state: "configured", version: null } });
    await f.logout(owner.token);
    expect((await send()).status).toBe(401);
  } finally {
    await f.close();
  }
});
