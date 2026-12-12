/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：使用真实 Valkey 验证 Director 主 turn 租约的命名空间、TTL 与 owner-token Lua CAS。
 */

import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import {
  DIRECTOR_MAIN_TURN_LEASE_TTL_MS,
  createDirectorMainTurnLeaseService,
  createValkeyClient,
  loadValkeyConfigFromEnv
} from "@narrative-maestro/core";
import type {
  DirectorMainTurnLease,
  DirectorMainTurnLeaseService,
  ValkeyClient,
  ValkeyClientLogger
} from "@narrative-maestro/core";
import { createUuidV7 } from "@narrative-maestro/shared";

const silentLogger: ValkeyClientLogger = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined
};

let client: ValkeyClient;
let service: DirectorMainTurnLeaseService;
const cleanup: DirectorMainTurnLease[] = [];

function integerReply(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) {
    throw new Error(`期望 Valkey integer reply，实际为 ${String(value)}`);
  }
  return value;
}

beforeAll(async () => {
  client = await createValkeyClient(loadValkeyConfigFromEnv(process.env), { logger: silentLogger });
  service = createDirectorMainTurnLeaseService({ client });
});

afterEach(async () => {
  const leases = cleanup.splice(0);
  const results = await Promise.allSettled(leases.map(async (lease) => service.release(lease)));
  const failures = results.filter((result): result is PromiseRejectedResult => result.status === "rejected");
  if (failures.length)
    throw new AggregateError(
      failures.map((failure): unknown => failure.reason),
      "清理主对话租约失败"
    );
});

afterAll(async () => {
  try {
    await service.close();
  } finally {
    await client.close();
  }
});

describe("真实 Valkey：Director main turn lease", () => {
  it("同 tenant/conversation 只允许一个 holder，不同协调域互相隔离", async () => {
    const tenant = createUuidV7();
    const conversation = createUuidV7();
    const first = await service.acquire(tenant, conversation);
    if (!first.acquired) throw new Error("首次 acquire 应成功");
    cleanup.push(first.lease);
    expect(first.lease.key).toBe(`nm:v1:lease:director-main:${tenant}:${conversation}`);
    await expect(service.acquire(tenant, conversation)).resolves.toEqual({ acquired: false });

    const otherTenant = await service.acquire(createUuidV7(), conversation);
    const otherConversation = await service.acquire(tenant, createUuidV7());
    expect(otherTenant.acquired).toBe(true);
    expect(otherConversation.acquired).toBe(true);
    if (otherTenant.acquired) cleanup.push(otherTenant.lease);
    if (otherConversation.acquired) cleanup.push(otherConversation.lease);
  });

  it("compare-and-renew 恢复固定 TTL，foreign owner 无法续租或释放", async () => {
    const acquired = await service.acquire(createUuidV7(), createUuidV7());
    if (!acquired.acquired) throw new Error("唯一 key 不应争用");
    cleanup.push(acquired.lease);
    await client.eval('return redis.call("PEXPIRE", KEYS[1], ARGV[1])', [acquired.lease.key], ["500"]);
    await expect(service.renew(acquired.lease)).resolves.toBe(true);
    const ttl = integerReply(
      await client.eval('return redis.call("PTTL", KEYS[1])', [acquired.lease.key], [])
    );
    expect(ttl).toBeGreaterThan(DIRECTOR_MAIN_TURN_LEASE_TTL_MS - 5_000);

    const foreign = { ...acquired.lease, ownerToken: createUuidV7() };
    await expect(service.isOwner(foreign)).resolves.toBe(false);
    await expect(service.renew(foreign)).resolves.toBe(false);
    await expect(service.release(foreign)).resolves.toBe(false);
    await expect(service.isOwner(acquired.lease)).resolves.toBe(true);
  });

  it("旧 holder 的迟到 release 不删除 TTL 回收后新 holder 的租约", async () => {
    const first = await service.acquire(createUuidV7(), createUuidV7());
    if (!first.acquired) throw new Error("首次 acquire 应成功");
    cleanup.push(first.lease);
    await client.eval('return redis.call("DEL", KEYS[1])', [first.lease.key], []);
    const second = await service.acquire(first.lease.tenantId, first.lease.conversationId);
    if (!second.acquired) throw new Error("删除旧租约后新 holder 应成功");
    cleanup.push(second.lease);

    await expect(service.release(first.lease)).resolves.toBe(false);
    await expect(service.isOwner(second.lease)).resolves.toBe(true);
  });
});
