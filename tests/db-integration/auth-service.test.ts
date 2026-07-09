/**
 * A.07甲 AuthService 真 PG 集成矩阵（方案甲，后端自管 session）。
 * 需 docker PG + db:migrate + db:roles；用 `pnpm test:db` 跑。每个用例用唯一 email 自隔离。
 *
 * 覆盖：① startSession 建 user+session、resolveSession 返回 user+tenant ② 同 email 二次登录幂等（同 user、同 tenant）
 *      ③ 无效 token → null ④ 过期 session → null ⑤ endSession 删除后 → null ⑥ 不同 email → 不同 user+tenant。
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  buildSystemDb,
  buildTenantDb,
  createAuthService,
  createDbClient,
  createPgTransactions,
  loadDbPoolConfigFromEnv
} from "@narrative-maestro/core";
import type { AuthService, DbClient } from "@narrative-maestro/core";
import { createUuidV7 } from "@narrative-maestro/shared";

const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;

let client: DbClient;
let service: AuthService;
let expiredService: AuthService; // 负 TTL：startSession 即产出已过期 session，用于验证过期分支

beforeAll(async () => {
  client = await createDbClient(loadDbPoolConfigFromEnv(process.env));
  const tx = createPgTransactions({ client, buildTenantDb, buildSystemDb });
  service = createAuthService({
    withSystemTransaction: tx.withSystemTransaction,
    sessionTtlMs: THIRTY_DAYS_MS
  });
  expiredService = createAuthService({
    withSystemTransaction: tx.withSystemTransaction,
    sessionTtlMs: -60_000
  });
});

afterAll(async () => {
  await client.close();
});

function uniqueEmail(): string {
  return `${createUuidV7()}@test.local`;
}

describe("A.07甲 AuthService 真 PG", () => {
  it("startSession 建 user+session；resolveSession 返回 user+tenant", async () => {
    const email = uniqueEmail();
    const s = await service.startSession({ email, name: "作者甲" });
    expect(s.sessionToken.length).toBeGreaterThan(0);
    expect(s.expires.getTime()).toBeGreaterThan(Date.now());

    const resolved = await service.resolveSession(s.sessionToken);
    expect(resolved).not.toBeNull();
    if (resolved) {
      expect(resolved.user.email).toBe(email);
      expect(resolved.user.id).toBe(s.userId);
      expect(resolved.tenant.ownerUserId).toBe(s.userId);
      expect(resolved.tenant.id.length).toBeGreaterThan(0);
    }
  });

  it("同 email 二次登录：user 复用 + 默认 tenant 幂等（不建第二个）", async () => {
    const email = uniqueEmail();
    const s1 = await service.startSession({ email, name: "作者乙" });
    const r1 = await service.resolveSession(s1.sessionToken);
    const s2 = await service.startSession({ email, name: "作者乙改名" });
    const r2 = await service.resolveSession(s2.sessionToken);

    expect(s2.userId).toBe(s1.userId); // 同 user（按 email upsert）
    expect(s2.sessionToken).not.toBe(s1.sessionToken); // 每次新 token
    expect(r1?.tenant.id).toBe(r2?.tenant.id); // 默认 tenant 幂等
  });

  it("resolveSession：无效 token → null", async () => {
    expect(await service.resolveSession("nonexistent-token")).toBeNull();
  });

  it("resolveSession：过期 session → null", async () => {
    const s = await expiredService.startSession({ email: uniqueEmail(), name: null });
    expect(await service.resolveSession(s.sessionToken)).toBeNull();
  });

  it("endSession 删除后 resolveSession → null", async () => {
    const s = await service.startSession({ email: uniqueEmail(), name: null });
    expect(await service.resolveSession(s.sessionToken)).not.toBeNull();
    await service.endSession(s.sessionToken);
    expect(await service.resolveSession(s.sessionToken)).toBeNull();
  });

  it("不同 email → 不同 user + 不同 tenant", async () => {
    const a = await service.startSession({ email: uniqueEmail(), name: null });
    const b = await service.startSession({ email: uniqueEmail(), name: null });
    const ra = await service.resolveSession(a.sessionToken);
    const rb = await service.resolveSession(b.sessionToken);

    expect(a.userId).not.toBe(b.userId);
    expect(ra?.tenant.id).not.toBe(rb?.tenant.id);
  });
});
