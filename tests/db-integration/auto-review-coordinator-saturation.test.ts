/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证自动审核扫描池在连接饱和与网络静默下的恢复和关闭。
 */

import { connect, createServer, type Socket } from "node:net";
import postgres from "postgres";
import { describe, expect, it, vi } from "vitest";
import {
  createAutoReviewCoordinator,
  createAutoReviewScanPool,
  createDbClient,
  loadDbPoolConfigFromEnv
} from "@narrative-maestro/core";

async function faultProxy(databaseUrl: string) {
  const target = new URL(databaseUrl);
  const host = target.hostname;
  const port = Number(target.port || "5432");
  let dropReplies = false;
  let refuse = false;
  const sockets = new Set<Socket>();
  const server = createServer((incoming) => {
    if (refuse) {
      incoming.destroy();
      return;
    }
    const outgoing = connect(port, host);
    sockets.add(incoming);
    sockets.add(outgoing);
    incoming.on("data", (data) => {
      outgoing.write(data);
    });
    outgoing.on("data", (data) => {
      if (!dropReplies) incoming.write(data);
    });
    incoming.on("error", () => undefined);
    outgoing.on("error", () => undefined);
    incoming.on("close", () => {
      sockets.delete(incoming);
      outgoing.destroy();
    });
    outgoing.on("close", () => {
      sockets.delete(outgoing);
      incoming.destroy();
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("缺少代理地址");
  target.hostname = "127.0.0.1";
  target.port = String(address.port);
  return {
    databaseUrl: target.toString(),
    drop: (value: boolean) => {
      dropReplies = value;
    },
    refuse: (value: boolean) => {
      refuse = value;
    },
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => {
          resolve();
        });
      })
  };
}

describe("自动审核扫描池与故障恢复", () => {
  it.skipIf(process.env["NM_TEST_GLOBAL_CONNECTION_LIMIT"] !== "1")(
    "真实 PostgreSQL 全局非保留连接耗尽后拒绝扫描，释放连接后恢复",
    async () => {
      const config = loadDbPoolConfigFromEnv(process.env);
      const probe = postgres(config.systemDatabaseUrl, { max: 1, connect_timeout: 3 });
      try {
        const capacity = await probe<{ db: string; maximum: number; reserved: number }[]>`
          select current_database() as db, current_setting('max_connections')::int as maximum,
                 current_setting('superuser_reserved_connections')::int as reserved
        `;
        if (capacity[0]?.db !== "nm255_capacity" || capacity[0].maximum !== 6 || capacity[0].reserved !== 1)
          throw new Error("连接耗尽实验仅允许专门创建的低配隔离数据库");
      } finally {
        await probe.end({ timeout: 1 });
      }
      const occupants = Array.from({ length: 5 }, () =>
        postgres(config.systemDatabaseUrl, { max: 1, connect_timeout: 3 })
      );
      const source = createAutoReviewScanPool(config, { operationTimeoutMs: 3_000 });
      try {
        await Promise.all(occupants.map((connection) => connection`select 1`));
        let failure: unknown;
        try {
          await source.withScan((repository) => repository.listUnsettledAutoReviewRequests({ limit: 1 }));
        } catch (error) {
          failure = error;
        }
        expect(failure).toMatchObject({ reason: "unavailable", cause: { code: "53300" } });
        await occupants.pop()?.end({ timeout: 1 });
        await vi.waitFor(
          async () => {
            const result = await source.withScan((repository) =>
              repository.listUnsettledAutoReviewRequests({ limit: 1 })
            );
            expect(result.items).toBeDefined();
          },
          { timeout: 8_000, interval: 100 }
        );
      } finally {
        await source.close();
        await Promise.all(occupants.map((connection) => connection.end({ timeout: 1 })));
      }
    },
    20_000
  );
  it("共享 system 池没有空闲连接时关闭不等待其他长查询", async () => {
    const config = loadDbPoolConfigFromEnv(process.env);
    const observer = await createDbClient(config);
    const limited = await createDbClient({ ...config, maxConnections: 1 });
    const coordinator = createAutoReviewCoordinator({
      scanSource: createAutoReviewScanPool(config),
      reviewerService: { review: () => Promise.reject(new Error("不得派发")) },
      onDiagnostic: () => undefined
    });
    try {
      const rows = await limited.system<{ pid: number }[]>`select pg_backend_pid() as pid`;
      const pid = rows[0]?.pid;
      if (pid === undefined) throw new Error("缺少连接进程 ID");
      const occupied = limited.system`select pg_sleep(1)`;
      const occupiedResult = occupied.then(() => undefined);
      await vi.waitFor(async () => {
        const status = await observer.system<{ running: boolean }[]>`
          select wait_event = 'PgSleep' as running from pg_stat_activity where pid = ${pid}
        `;
        expect(status[0]?.running).toBe(true);
      });
      coordinator.start();
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 40);
      });
      const closing = coordinator.close();
      const closedQuickly = await Promise.race([
        closing.then(() => true),
        new Promise<boolean>((resolve) => {
          setTimeout(() => {
            resolve(false);
          }, 200);
        })
      ]);
      await occupiedResult;
      await closing;
      expect(closedQuickly).toBe(true);
    } finally {
      await coordinator.close();
      await Promise.all([limited.close(), observer.close()]);
    }
  });

  it("网络静默触发客户端截止、销毁专用池并在下次扫描重建", async () => {
    const config = loadDbPoolConfigFromEnv(process.env);
    const proxy = await faultProxy(config.systemDatabaseUrl);
    const source = createAutoReviewScanPool(
      { ...config, systemDatabaseUrl: proxy.databaseUrl },
      { operationTimeoutMs: 250, shutdownTimeoutSec: 0.1 }
    );
    try {
      await source.withScan((repository) => repository.listUnsettledAutoReviewRequests({ limit: 1 }));
      proxy.drop(true);
      await expect(
        source.withScan((repository) => repository.listUnsettledAutoReviewRequests({ limit: 1 }))
      ).rejects.toMatchObject({ reason: "deadline" });
      proxy.drop(false);
      const recovered = await source.withScan((repository) =>
        repository.listUnsettledAutoReviewRequests({ limit: 1 })
      );
      expect(recovered.items).toBeDefined();
    } finally {
      await source.close();
      await proxy.close();
    }
  });

  it("关闭期间网络静默的专用扫描会被限时回收且拒绝新扫描", async () => {
    const config = loadDbPoolConfigFromEnv(process.env);
    const proxy = await faultProxy(config.systemDatabaseUrl);
    const source = createAutoReviewScanPool(
      { ...config, systemDatabaseUrl: proxy.databaseUrl },
      { operationTimeoutMs: 5_000, shutdownTimeoutSec: 0.1 }
    );
    try {
      await source.withScan((repository) => repository.listUnsettledAutoReviewRequests({ limit: 1 }));
      proxy.drop(true);
      const running = source.withScan((repository) =>
        repository.listUnsettledAutoReviewRequests({ limit: 1 })
      );
      const result = running.then(
        () => null,
        (error: unknown) => error
      );
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 40);
      });
      const started = performance.now();
      const closing = source.close();
      await expect(
        source.withScan((repository) => repository.listUnsettledAutoReviewRequests({ limit: 1 }))
      ).rejects.toMatchObject({ reason: "closed" });
      await closing;
      expect(await result).toMatchObject({ reason: "closed" });
      expect(performance.now() - started).toBeLessThan(1_000);
    } finally {
      await source.close();
      await proxy.close();
    }
  });

  it("错误角色不能访问工作集；连接不可用后恢复不需要重启 API", async () => {
    const config = loadDbPoolConfigFromEnv(process.env);
    const wrongRole = createAutoReviewScanPool({ ...config, systemDatabaseUrl: config.appDatabaseUrl });
    let called = false;
    try {
      await expect(
        wrongRole.withScan(() => {
          called = true;
          return Promise.resolve();
        })
      ).rejects.toMatchObject({ reason: "role_invalid" });
      expect(called).toBe(false);
    } finally {
      await wrongRole.close();
    }
    const proxy = await faultProxy(config.systemDatabaseUrl);
    proxy.refuse(true);
    const source = createAutoReviewScanPool(
      { ...config, systemDatabaseUrl: proxy.databaseUrl },
      { operationTimeoutMs: 1_000 }
    );
    try {
      await expect(
        source.withScan((repository) => repository.listUnsettledAutoReviewRequests({ limit: 1 }))
      ).rejects.toMatchObject({ reason: "deadline" });
      proxy.refuse(false);
      await vi.waitFor(
        async () => {
          const result = await source.withScan((repository) =>
            repository.listUnsettledAutoReviewRequests({ limit: 1 })
          );
          expect(result.items).toBeDefined();
        },
        { timeout: 5_000, interval: 50 }
      );
    } finally {
      await source.close();
      await proxy.close();
    }
  });
});
