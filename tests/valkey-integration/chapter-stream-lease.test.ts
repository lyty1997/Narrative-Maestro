/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：使用真实 Valkey 验证章节短租约的 TTL、竞争与 Lua 所有权 CAS。
 */

import { execFileSync } from "node:child_process";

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

const silentLogger: ValkeyClientLogger = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined
};

let client: ValkeyClient;
let service: ChapterStreamLeaseService;
const cleanupLeases: ChapterStreamLease[] = [];
const COMPOSE_ARGS = [
  "compose",
  "--env-file",
  ".env",
  "-f",
  "deploy/docker-compose.dev.yml",
  "exec",
  "-T",
  "valkey",
  "valkey-cli",
  "--raw"
] as const;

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

function applicationClientIds(): ReadonlySet<number> {
  const output = execFileSync("docker", [...COMPOSE_ARGS, "CLIENT", "LIST", "TYPE", "normal"], {
    cwd: process.cwd(),
    encoding: "utf8"
  });
  const ids = new Set<number>();
  for (const line of output.split("\n")) {
    // 当前 valkey-cli 自己也出现在列表里；按 cmd 排除它，只比较长连接应用 client。
    if (line.length === 0 || line.includes("cmd=client|list")) continue;
    const id = /(?:^|\s)id=(\d+)(?:\s|$)/.exec(line)?.[1];
    if (id !== undefined) ids.add(Number(id));
  }
  return ids;
}

function killClient(id: number): void {
  const reply = execFileSync("docker", [...COMPOSE_ARGS, "CLIENT", "KILL", "ID", String(id)], {
    cwd: process.cwd(),
    encoding: "utf8"
  }).trim();
  if (reply !== "1") throw new Error(`精确终止 Valkey client ${String(id)} 失败：${reply}`);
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
  await Promise.allSettled(leases.map(async (lease) => service.release(lease)));
});

afterAll(async () => {
  await service.close();
  await client.close();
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
    const before = applicationClientIds();
    const errorEvents: Readonly<Record<string, unknown>>[] = [];
    const observableLogger: ValkeyClientLogger = {
      info: () => undefined,
      warn: () => undefined,
      error: (obj) => {
        errorEvents.push(obj);
      }
    };
    const isolated = await createValkeyClient(loadValkeyConfigFromEnv(process.env), {
      logger: observableLogger
    });
    try {
      await isolated.ping();
      const after = applicationClientIds();
      const created = [...after].filter((id) => !before.has(id));
      expect(created).toHaveLength(1);
      const targetId = created[0];
      if (targetId === undefined) throw new Error("未识别测试 client id");

      let resolveUnavailable: (error: Error) => void = () => undefined;
      const unavailable = new Promise<Error>((resolve) => {
        resolveUnavailable = resolve;
      });
      const unsubscribe = isolated.subscribeUnavailable(resolveUnavailable);
      const epoch = isolated.connectionEpoch;
      killClient(targetId);

      const failure = await unavailable;
      expect(failure).toBeInstanceOf(Error);
      expect(isolated.connectionEpoch).toBe(epoch + 1);
      expect(errorEvents).toContainEqual(expect.objectContaining({ event: "valkey.client.error" }));
      unsubscribe();

      await waitUntilReady(isolated);
      await expect(isolated.ping()).resolves.toBe("PONG");
    } finally {
      await isolated.close();
    }
  });
});
