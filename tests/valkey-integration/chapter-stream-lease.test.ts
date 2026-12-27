/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：使用真实 Valkey 验证章节短租约的 TTL、竞争与 Lua 所有权 CAS。
 */

import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import {
  CHAPTER_STREAM_LEASE_TTL_MS,
  createChapterStreamLeaseService,
  createValkeyClient,
  loadValkeyConfigFromEnv
} from "@narrative-maestro/core";
import type {
  ChapterStreamLease,
  ChapterStreamLeaseService,
  ValkeyClient,
  ValkeyClientLogger
} from "@narrative-maestro/core";
import { createUuidV7 } from "@narrative-maestro/shared";
import { createNodeRedisDriver } from "../../packages/core/src/adapters/valkey/client.ts";

const silentLogger: ValkeyClientLogger = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined
};

let client: ValkeyClient;
let service: ChapterStreamLeaseService;
const cleanupLeases: ChapterStreamLease[] = [];

function integerReply(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) {
    throw new Error(`期望 Valkey integer reply，实际为 ${String(value)}`);
  }
  return value;
}

async function acquire(): Promise<ChapterStreamLease> {
  const result = await service.acquire(createUuidV7(), createUuidV7());
  if (!result.acquired) throw new Error("唯一 integration key 不应争用");
  cleanupLeases.push(result.lease);
  return result.lease;
}

async function waitUntilReady(target: ValkeyClient): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!target.isReady) {
    if (Date.now() >= deadline) throw new Error("Valkey client 断线后 5s 内未恢复 ready");
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

beforeAll(async () => {
  client = await createValkeyClient(loadValkeyConfigFromEnv(process.env), { logger: silentLogger });
  service = createChapterStreamLeaseService({ client });
});

afterEach(async () => {
  const leases = cleanupLeases.splice(0);
  const results = await Promise.allSettled(leases.map(async (lease) => service.release(lease)));
  const failures = results.filter((result): result is PromiseRejectedResult => result.status === "rejected");
  if (failures.length)
    throw new AggregateError(
      failures.map((failure): unknown => failure.reason),
      "清理章节租约失败"
    );
});

afterAll(async () => {
  try {
    await service.close();
  } finally {
    await client.close();
  }
});

describe("真实 Valkey：共享 client 与章节 streaming lease", () => {
  it("PING 可供 readiness 复用", async () => {
    await expect(client.ping()).resolves.toBe("PONG");
  });

  it("同章第二 acquire 失败；不同 tenant / chapter key 相互隔离", async () => {
    const tenantA = createUuidV7();
    const tenantB = createUuidV7();
    const chapterA = createUuidV7();
    const chapterB = createUuidV7();
    const first = await service.acquire(tenantA, chapterA);
    if (!first.acquired) throw new Error("首次 acquire 应成功");
    cleanupLeases.push(first.lease);

    await expect(service.acquire(tenantA, chapterA)).resolves.toEqual({ acquired: false });
    const otherTenant = await service.acquire(tenantB, chapterA);
    const otherChapter = await service.acquire(tenantA, chapterB);
    expect(otherTenant.acquired).toBe(true);
    expect(otherChapter.acquired).toBe(true);
    if (otherTenant.acquired) cleanupLeases.push(otherTenant.lease);
    if (otherChapter.acquired) cleanupLeases.push(otherChapter.lease);
  });

  it("renew 用 compare-and-PEXPIRE 把缩短的 TTL 恢复为 30s；非 owner 返回 false", async () => {
    const lease = await acquire();
    await client.eval('return redis.call("PEXPIRE", KEYS[1], ARGV[1])', [lease.key], ["500"]);
    const before = integerReply(await client.eval('return redis.call("PTTL", KEYS[1])', [lease.key], []));
    expect(before).toBeGreaterThan(0);
    expect(before).toBeLessThanOrEqual(500);

    await expect(service.renew(lease)).resolves.toBe(true);
    const after = integerReply(await client.eval('return redis.call("PTTL", KEYS[1])', [lease.key], []));
    expect(after).toBeGreaterThan(CHAPTER_STREAM_LEASE_TTL_MS - 5_000);

    const foreign = { ...lease, ownerToken: createUuidV7() };
    await expect(service.renew(foreign)).resolves.toBe(false);
    await expect(service.isOwner(foreign)).resolves.toBe(false);
  });

  it("A 的迟到 release 不删除后来 B 的租约；B 仍是 owner", async () => {
    const leaseA = await acquire();
    await client.eval('return redis.call("DEL", KEYS[1])', [leaseA.key], []);
    const resultB = await service.acquire(leaseA.tenantId, leaseA.chapterId);
    if (!resultB.acquired) throw new Error("删除 A 后 B acquire 应成功");
    cleanupLeases.push(resultB.lease);

    await expect(service.release(leaseA)).resolves.toBe(false);
    await expect(service.isOwner(resultB.lease)).resolves.toBe(true);
    await expect(service.release(resultB.lease)).resolves.toBe(true);
    await expect(service.release(resultB.lease)).resolves.toBe(false);
  });

  it("不 release 时由 TTL 回收，随后可重新 acquire", async () => {
    const first = await acquire();
    await client.eval('return redis.call("PEXPIRE", KEYS[1], ARGV[1])', [first.key], ["80"]);
    await new Promise((resolve) => setTimeout(resolve, 150));

    const second = await service.acquire(first.tenantId, first.chapterId);
    expect(second.acquired).toBe(true);
    if (second.acquired) cleanupLeases.push(second.lease);
  });

  it("独立 client close 后 socket 不再 ready，重复 close 幂等", async () => {
    const isolated = await createValkeyClient(loadValkeyConfigFromEnv(process.env), { logger: silentLogger });
    await expect(isolated.ping()).resolves.toBe("PONG");
    await isolated.close();
    await expect(isolated.close()).resolves.toBeUndefined();
    expect(isolated.isReady).toBe(false);
  });

  it("精确断开测试 client 会广播可观测错误并递增 epoch；重连后仅新任务继续", async () => {
    const errorEvents: Readonly<Record<string, unknown>>[] = [];
    const observableLogger: ValkeyClientLogger = {
      info: () => undefined,
      warn: () => undefined,
      error: (obj) => {
        errorEvents.push(obj);
      }
    };
    const clientId: { read?: () => Promise<number> } = {};
    const controller: { kill?: (id: number) => Promise<unknown> } = {};
    const config = loadValkeyConfigFromEnv(process.env);
    const isolated = await createValkeyClient(config, {
      logger: observableLogger,
      driverFactory: (source) => createNodeRedisDriver(source, (readId) => (clientId.read = readId))
    });
    let other: ValkeyClient | undefined;
    try {
      other = await createValkeyClient(config, {
        logger: silentLogger,
        driverFactory: (source) =>
          createNodeRedisDriver(source, (_readId, killId) => {
            controller.kill = killId;
          })
      });
      await isolated.ping();
      if (!clientId.read) throw new Error("测试 driver 未提供自己的 client id");
      const targetId = await clientId.read();

      let resolveUnavailable: (error: Error) => void = () => undefined;
      const unavailable = new Promise<Error>((resolve) => {
        resolveUnavailable = resolve;
      });
      const unsubscribe = isolated.subscribeUnavailable(resolveUnavailable);
      const epoch = isolated.connectionEpoch;
      if (!controller.kill) throw new Error("测试控制连接未就绪");
      const killed = await controller.kill(targetId);
      if (killed !== 1) throw new Error(`精确终止 Valkey client 失败：${String(killed)}`);

      const failure = await unavailable;
      expect(failure).toBeInstanceOf(Error);
      expect(isolated.connectionEpoch).toBe(epoch + 1);
      expect(errorEvents).toContainEqual(expect.objectContaining({ event: "valkey.client.error" }));
      unsubscribe();

      await waitUntilReady(isolated);
      await expect(isolated.ping()).resolves.toBe("PONG");
      await expect(other.ping()).resolves.toBe("PONG");
    } finally {
      try {
        await other?.close();
      } finally {
        await isolated.close();
      }
    }
  });
});

it("相同资源 ID 下写作委托与正式章节锁互不影响，旧令牌不能在接手后续租或释放", async () => {
  const regular = await acquire();
  const proposals = createChapterStreamLeaseService({ client, purpose: "writer-proposal" });
  try {
    const first = await proposals.acquire(regular.tenantId, regular.chapterId);
    if (!first.acquired) throw new Error("候选与章节锁冲突");
    cleanupLeases.push(first.lease);
    expect(first.lease.key).not.toBe(regular.key);
    expect(await proposals.renew(first.lease)).toBe(true);
    expect(await proposals.acquire(regular.tenantId, regular.chapterId)).toEqual({ acquired: false });
    expect(await proposals.release(first.lease)).toBe(true);
    const second = await proposals.acquire(regular.tenantId, regular.chapterId);
    if (!second.acquired) throw new Error("未能接手");
    cleanupLeases.push(second.lease);
    expect(await proposals.renew(first.lease)).toBe(false);
    expect(await proposals.release(first.lease)).toBe(false);
    expect(await proposals.isOwner(second.lease)).toBe(true);
    expect(await service.isOwner(regular)).toBe(true);
  } finally {
    await proposals.close();
  }
});
