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
  createAutoReviewSettlementPool,
  createDbClient,
  loadDbPoolConfigFromEnv
} from "@narrative-maestro/core";
import { createUuidV7 } from "@narrative-maestro/shared";
import { roles } from "./test-roles.ts";
import { parseTestDatabaseUrl } from "../../scripts/lib/test-database-target.ts";

const unusedSettlementSource = {
  reconcile: () => Promise.reject(new Error("不得进行租户写入")),
  close: () => Promise.resolve()
};

async function faultProxy(databaseUrl: string) {
  const target = parseTestDatabaseUrl(databaseUrl, "测试代理连接");
  const host = target.hostname;
  const port = Number(target.port);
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
    disconnect: () => {
      for (const socket of sockets) socket.destroy();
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
  it("旧终态清理等待饱和业务池时，关闭不等待无关事务", async () => {
    const config = loadDbPoolConfigFromEnv(process.env);
    const limited = await createDbClient({ ...config, maxConnections: 1 });
    const source = createAutoReviewSettlementPool(config);
    const settled = {
      requestId: createUuidV7(),
      tenantId: createUuidV7(),
      userId: createUuidV7(),
      generation: createUuidV7()
    };
    let started!: () => void;
    const cleanupStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    const coordinator = createAutoReviewCoordinator({
      scanSource: {
        close: () => Promise.resolve(),
        withScan: (fn) =>
          fn({
            listUnsettledAutoReviewRequests: () =>
              Promise.resolve({ items: [], invalid: [], settled: [settled], nextCursor: null }),
            findUnsettledAutoReviewRequest: () => Promise.resolve(null)
          })
      },
      reviewerService: { review: () => Promise.reject(new Error("不得派发")) },
      settlementSource: {
        reconcile: (item) => {
          started();
          return source.reconcile(item);
        },
        close: () => source.close()
      },
      onDiagnostic: () => undefined
    });
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    let holderStarted!: () => void;
    const holderReady = new Promise<void>((resolve) => {
      holderStarted = resolve;
    });
    const holder = limited.app.begin(async () => {
      holderStarted();
      await blocked;
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await holderReady;
      coordinator.start();
      await cleanupStarted;
      await Promise.race([
        coordinator.close(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            reject(new Error("关闭仍在等待被其他事务占用的业务连接"));
          }, 1000);
        })
      ]);
    } finally {
      clearTimeout(timer);
      release();
      await holder;
      await coordinator.close();
      await limited.close();
    }
  });

  it("旧终态复核连接网络静默时按截止销毁，并在下次复核重建", async () => {
    const config = loadDbPoolConfigFromEnv(process.env);
    const proxy = await faultProxy(config.appDatabaseUrl);
    const source = createAutoReviewSettlementPool(
      { ...config, appDatabaseUrl: proxy.databaseUrl },
      { operationTimeoutMs: 250, shutdownTimeoutSec: 0.1 }
    );
    const candidate = {
      requestId: createUuidV7(),
      tenantId: createUuidV7(),
      userId: createUuidV7(),
      generation: createUuidV7()
    };
    try {
      await expect(source.reconcile(candidate)).resolves.toBe(false);
      proxy.drop(true);
      await expect(source.reconcile(candidate)).rejects.toMatchObject({ reason: "deadline" });
      proxy.drop(false);
      await expect(source.reconcile(candidate)).resolves.toBe(false);
    } finally {
      await source.close();
      await proxy.close();
    }
  });

  it("旧终态复核连接中途断开后可以重连，不遗留事务回调", async () => {
    const config = loadDbPoolConfigFromEnv(process.env);
    const proxy = await faultProxy(config.appDatabaseUrl);
    const source = createAutoReviewSettlementPool(
      { ...config, appDatabaseUrl: proxy.databaseUrl },
      { operationTimeoutMs: 1_000, shutdownTimeoutSec: 0.1 }
    );
    const candidate = {
      requestId: createUuidV7(),
      tenantId: createUuidV7(),
      userId: createUuidV7(),
      generation: createUuidV7()
    };
    try {
      await expect(source.reconcile(candidate)).resolves.toBe(false);
      proxy.drop(true);
      const interrupted = source.reconcile(candidate).then(
        () => null,
        (error: unknown) => error
      );
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 40);
      });
      proxy.disconnect();
      proxy.drop(false);
      expect(await interrupted).toMatchObject({ reason: "unavailable" });
      await expect(source.reconcile(candidate)).resolves.toBe(false);
    } finally {
      await source.close();
      await proxy.close();
    }
  });

  it("关闭时网络静默的旧终态复核被回收且不再接单", async () => {
    const config = loadDbPoolConfigFromEnv(process.env);
    const proxy = await faultProxy(config.appDatabaseUrl);
    const source = createAutoReviewSettlementPool(
      { ...config, appDatabaseUrl: proxy.databaseUrl },
      { operationTimeoutMs: 5_000, shutdownTimeoutSec: 0.1 }
    );
    const candidate = {
      requestId: createUuidV7(),
      tenantId: createUuidV7(),
      userId: createUuidV7(),
      generation: createUuidV7()
    };
    try {
      await expect(source.reconcile(candidate)).resolves.toBe(false);
      proxy.drop(true);
      const result = source.reconcile(candidate).then(
        () => null,
        (error: unknown) => error
      );
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 40);
      });
      const started = performance.now();
      const closing = source.close();
      await expect(source.reconcile(candidate)).rejects.toMatchObject({ reason: "closed" });
      expect(source.close()).toBe(closing);
      await closing;
      expect(await result).toMatchObject({ reason: "closed" });
      expect(performance.now() - started).toBeLessThan(1_000);
    } finally {
      await source.close();
      await proxy.close();
    }
  });

  it("终态复核每次在实际事务连接上拒绝失去 RLS 约束的角色", async () => {
    const config = loadDbPoolConfigFromEnv(process.env);
    const observer = postgres(process.env["DATABASE_URL"] ?? "", { max: 1 });
    const source = createAutoReviewSettlementPool(config);
    const candidate = {
      requestId: createUuidV7(),
      tenantId: createUuidV7(),
      userId: createUuidV7(),
      generation: createUuidV7()
    };
    try {
      await expect(source.reconcile(candidate)).resolves.toBe(false);
      await observer`alter role ${observer(roles.app)} bypassrls`;
      await expect(source.reconcile(candidate)).rejects.toMatchObject({ reason: "role_invalid" });
      await observer`alter role ${observer(roles.app)} nobypassrls`;
      await expect(source.reconcile(candidate)).resolves.toBe(false);
    } finally {
      try {
        await observer`alter role ${observer(roles.app)} nobypassrls`;
      } finally {
        await Promise.all([source.close(), observer.end()]);
      }
    }
  });

  it.skipIf(process.env["NM_TEST_GLOBAL_CONNECTION_LIMIT"] !== "1")(
    "真实 PostgreSQL 全局非保留连接耗尽后拒绝扫描，释放连接后恢复",
    async () => {
      const config = loadDbPoolConfigFromEnv(process.env);
      const probe = postgres(config.systemDatabaseUrl, { max: 1, connect_timeout: 3 });
      try {
        const capacity = await probe<
          { db: string; marker: string | null; maximum: number; reserved: number; extra_reserved: number }[]
        >`
          select current_database() as db, current_setting('max_connections')::int as maximum,
                 current_setting('superuser_reserved_connections')::int as reserved,
                 coalesce(current_setting('reserved_connections', true), '0')::int as extra_reserved,
                 shobj_description(d.oid, 'pg_database') as marker from pg_database d where d.datname=current_database()
        `;
        const row = capacity[0];
        const run = /^nm_test_app_([a-f0-9]{24})$/u.exec(roles.app)?.[1];
        const dedicated = run
          ? process.env["NM_TEST_MAINTENANCE_DB"] === "nm255_capacity" &&
            row?.db === `nm_test_${run}` &&
            row.marker === `narrative-maestro-test:${run}`
          : row?.db === "nm255_capacity";
        if (!dedicated || row?.maximum !== 6 || row.reserved !== 1 || row.extra_reserved !== 0)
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
    const source = createAutoReviewScanPool(config);
    let started!: () => void;
    const scanStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    const coordinator = createAutoReviewCoordinator({
      settlementSource: unusedSettlementSource,
      scanSource: {
        close: () => source.close(),
        withScan: (callback) =>
          source.withScan((repository) => {
            started();
            return callback(repository);
          })
      },
      reviewerService: { review: () => Promise.reject(new Error("不得派发")) },
      onDiagnostic: () => undefined
    });
    let waiter: Promise<unknown> | undefined;
    try {
      const [backend] = await limited.system<{ pid: number }[]>`select pg_backend_pid() as pid`;
      if (!backend) throw new Error("缺少连接进程 ID");
      const pid = backend.pid;
      await observer.system.begin(async (holder) => {
        await holder`select pg_advisory_xact_lock(${pid}::bigint)`;
        waiter = limited.system`select pg_advisory_xact_lock(${pid}::bigint)`.execute();
        const blocked = async () => {
          const [row] = await holder`select pg_backend_pid() = any(pg_blocking_pids(${pid})) as blocked`;
          expect(row?.["blocked"]).toBe(true);
        };
        await vi.waitFor(blocked);
        let watchdog: ReturnType<typeof setTimeout> | undefined;
        try {
          coordinator.start();
          await Promise.race([
            scanStarted.then(() => coordinator.close()),
            new Promise<never>((_, reject) => {
              watchdog = setTimeout(() => {
                reject(new Error("独立扫描启动或关闭等待共享连接"));
              }, 10_000);
            })
          ]);
          await blocked();
        } finally {
          clearTimeout(watchdog);
        }
      });
    } finally {
      await waiter;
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
