/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在共享 PostgreSQL 和 Gitea 中创建并回收本次数据库测试专属资源。
 */
import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

import postgres from "postgres";
import { z } from "zod";
import { interactiveCli } from "./lib/cli-input-mode.mjs";
import { processRows, signalGroup, waitForGroup } from "./lib/process-group.mjs";
import { testWebAppParent } from "./lib/next-options.mjs";
import {
  dropTestDatabase,
  parseTestDatabaseUrl,
  runTestMigration,
  testDatabaseEnvironment,
  testDatabaseUrl,
  verifyTestAdmin
} from "./lib/test-database-target.ts";
import { assertTestDirectoryAvailable, cleanupTestDirectory } from "./lib/test-directories.mjs";
import { mapMigrationRoles, testRoles } from "./lib/test-role-map.mjs";
import { needsTestGitea, removeTestOrg } from "./lib/test-gitea.ts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const script = fileURLToPath(import.meta.url);
const shutdownTimeoutMs = 55_000;

interface Target {
  readonly url: URL;
  readonly clusterId: string;
  readonly ownerOid: number;
}

interface Resources {
  readonly id: string;
  readonly database: string;
  readonly auxiliaryDatabase: string;
  readonly appRole: string;
  readonly systemRole: string;
  readonly org: string;
  readonly marker: string;
  readonly withGitea: boolean;
}

function resources(id: string, withGitea: boolean): Resources {
  if (!/^[a-f0-9]{24}$/u.test(id)) throw new Error("隔离测试运行标识无效");
  return {
    id,
    database: `nm_test_${id}`,
    auxiliaryDatabase: `nm_mig_runner_bad_${id}`,
    appRole: `nm_test_app_${id}`,
    systemRole: `nm_test_sys_${id}`,
    org: `nmtest${id}`,
    marker: `narrative-maestro-test:${id}`,
    withGitea
  };
}

function databaseUrls(): { admin: URL; app: URL; system: URL } {
  const source = process.env["DATABASE_URL"];
  const appSource = process.env["APP_DATABASE_URL"];
  const systemSource = process.env["SYSTEM_DATABASE_URL"];
  if (!source || !appSource || !systemSource) throw new Error("缺少数据库管理、业务或系统连接配置");
  const url = parseTestDatabaseUrl(source, "DATABASE_URL");
  const app = parseTestDatabaseUrl(appSource, "APP_DATABASE_URL");
  const system = parseTestDatabaseUrl(systemSource, "SYSTEM_DATABASE_URL");
  if (
    [app, system].some(
      (candidate) =>
        candidate.hostname !== url.hostname ||
        candidate.port !== url.port ||
        candidate.pathname !== url.pathname
    ) ||
    decodeURIComponent(url.pathname.slice(1)) !== (process.env["POSTGRES_DB"] ?? "narrative_maestro") ||
    decodeURIComponent(url.username) !== (process.env["POSTGRES_USER"] ?? "narrative")
  ) {
    throw new Error("数据库连接必须指向同一个已配置的本机服务和原始数据库");
  }
  return { admin: url, app, system };
}

function connect(url: URL): postgres.Sql {
  return postgres(url.href, {
    max: 1,
    connect_timeout: 5,
    onnotice: () => undefined,
    connection: { application_name: "nm-isolated-test", statement_timeout: 30_000 }
  });
}

async function target(url: URL): Promise<Target> {
  const sql = connect(url);
  try {
    const identity = await verifyTestAdmin(sql, {
      database: decodeURIComponent(url.pathname.slice(1)),
      user: decodeURIComponent(url.username)
    });
    return { url, ...identity };
  } finally {
    await sql.end({ timeout: 2 });
  }
}

async function withMaintenanceConnection(
  info: Target,
  run: (sql: postgres.ReservedSql) => Promise<void>
): Promise<void> {
  const pool = connect(info.url);
  try {
    const sql = await pool.reserve();
    try {
      const identity = await verifyTestAdmin(sql, {
        database: decodeURIComponent(info.url.pathname.slice(1)),
        user: decodeURIComponent(info.url.username),
        clusterId: info.clusterId
      });
      if (identity.ownerOid !== info.ownerOid) throw new Error("数据库测试管理角色已更换");
      await run(sql);
    } finally {
      sql.release();
    }
  } finally {
    await pool.end({ timeout: 2 });
  }
}

async function assertAvailable(info: Target, item: Resources): Promise<void> {
  const sql = connect(info.url);
  try {
    const [row] = await sql<{ db_count: number; role_count: number }[]>`
      SELECT (SELECT count(*)::int FROM pg_database WHERE datname IN (${item.database}, ${item.auxiliaryDatabase})) AS db_count,
        (SELECT count(*)::int FROM pg_roles WHERE rolname IN (${item.appRole}, ${item.systemRole})) AS role_count
    `;
    if (row?.db_count !== 0 || row.role_count !== 0) throw new Error("随机测试资源名已存在，拒绝使用");
  } finally {
    await sql.end({ timeout: 2 });
  }
  for (const directory of testDirectories(item)) await assertTestDirectoryAvailable(directory);
}

function testDirectories(item: Resources): readonly string[] {
  return [
    join(testWebAppParent(root), `nm-runtime-${item.id}`),
    join(tmpdir(), `nm-migration-0019-${item.id}`),
    join(tmpdir(), `nm-migration-runner-${item.id}`)
  ];
}

function gitea(): { base: string; token: string } | undefined {
  const token = process.env["GITEA_ADMIN_TOKEN"];
  if (!token) return undefined;
  const raw = process.env["GITEA_BASE_URL"];
  if (!raw) throw new Error("配置 Gitea token 时必须提供本机 Gitea 地址");
  const url = new URL(raw);
  if (
    !["http:", "https:"].includes(url.protocol) ||
    !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) ||
    url.pathname !== "/" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new Error("隔离测试只允许使用本机 Gitea");
  }
  return { base: url.origin, token };
}

async function giteaRequest(path: string, method = "GET", body?: unknown): Promise<Response> {
  const config = gitea();
  if (!config) throw new Error("Gitea 未配置");
  return await fetch(`${config.base}/api/v1${path}`, {
    method,
    headers: {
      authorization: `token ${config.token}`,
      ...(body === undefined ? {} : { "content-type": "application/json" })
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(10_000)
  });
}

async function createOrg(item: Resources): Promise<void> {
  if (!item.withGitea || !gitea()) return;
  const existing = await giteaRequest(`/orgs/${item.org}`);
  if (existing.status !== 404) throw new Error("测试 Gitea 组织已存在或无法验证，拒绝使用");
  const response = await giteaRequest("/orgs", "POST", {
    username: item.org,
    description: item.marker,
    visibility: "private"
  });
  if (!response.ok) throw new Error(`创建测试 Gitea 组织失败：HTTP ${String(response.status)}`);
  const body: unknown = await response.json();
  if (typeof body !== "object" || body === null || !("username" in body) || body.username !== item.org) {
    throw new Error("创建的测试 Gitea 组织身份不匹配");
  }
}

async function removeOrg(item: Resources): Promise<void> {
  if (item.withGitea && gitea()) await removeTestOrg(item.org, item.marker, giteaRequest);
}

async function cleanup(info: Target, item: Resources): Promise<void> {
  const errors: unknown[] = [];
  for (const directory of testDirectories(item)) {
    try {
      await cleanupTestDirectory(directory, item.marker);
    } catch (error) {
      errors.push(error);
    }
  }
  try {
    await removeOrg(item);
  } catch (error) {
    errors.push(error);
  }
  try {
    await withMaintenanceConnection(info, async (sql) => {
      for (const name of [item.database, item.auxiliaryDatabase]) {
        try {
          await dropTestDatabase(sql, item.id, name, info.ownerOid);
        } catch (error) {
          errors.push(error);
        }
      }
      const found = await sql<{ rolname: string; marker: string | null }[]>`
      SELECT rolname, shobj_description(oid, 'pg_authid') AS marker FROM pg_roles
      WHERE rolname IN (${item.appRole}, ${item.systemRole})
    `;
      for (const role of found) {
        if (role.marker !== item.marker || ![item.appRole, item.systemRole].includes(role.rolname)) {
          throw new Error("测试角色归属不符，拒绝删除");
        }
        await sql.unsafe(`DROP ROLE "${role.rolname}"`);
      }
    });
  } catch (error) {
    errors.push(error);
  }
  if (errors.length) throw new AggregateError(errors, "测试资源清理失败");
}

async function initialize(info: Target, item: Resources, shouldStop: () => boolean): Promise<void> {
  const [{ checkReviewUpgrade, isReviewUpgrade }, { backfillAutoReviewWorkset }] = await Promise.all([
    import("../packages/core/migrations/review-upgrade-preflight.ts"),
    import("../packages/core/migrations/auto-review-workset-backfill.ts")
  ]);
  const sql = connect(testDatabaseUrl(info.url, item.database));
  const roles = testRoles(item.appRole, item.systemRole);
  const expected = {
    database: item.database,
    user: decodeURIComponent(info.url.username),
    clusterId: info.clusterId,
    marker: item.marker
  };
  try {
    await runTestMigration(sql, expected, async (tx) => {
      await tx`CREATE SCHEMA IF NOT EXISTS nm_meta`;
      await tx`CREATE TABLE IF NOT EXISTS nm_meta.schema_migrations (version text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`;
    });
    const directory = join(root, "packages/core/migrations");
    const files = (await readdir(directory))
      .filter((name) => /^\d{4}_.+\.sql$/u.test(name) && !name.endsWith(".down.sql"))
      .sort();
    if (!files.length) throw new Error("未找到数据库迁移文件");
    for (const file of files) {
      if (shouldStop()) throw new Error("数据库测试已中止");
      const version = file.slice(0, -4);
      const migration = mapMigrationRoles(await readFile(join(directory, file), "utf8"), roles);
      await runTestMigration(sql, expected, async (tx) => {
        if (isReviewUpgrade(version)) await checkReviewUpgrade(tx, version);
        if (version === "0018_auto_review_workset") {
          await tx`LOCK TABLE projects, event_store IN SHARE MODE`;
          await tx`SELECT set_config('nm.review_workset_backfill', '1', true)`;
        }
        await tx.unsafe(migration).simple();
        if (version === "0018_auto_review_workset") await backfillAutoReviewWorkset(tx);
        await tx`INSERT INTO nm_meta.schema_migrations(version) VALUES (${version})`;
      });
    }
  } finally {
    await sql.end({ timeout: 2 });
  }
}

const handoff = z.object({
  type: z.literal("start"),
  controller: z.number().int().positive(),
  worker: z.number().int().positive(),
  id: z.string().regex(/^[a-f0-9]{24}$/u),
  clusterId: z.string().regex(/^\d+$/u),
  ownerOid: z.number().int().positive(),
  withGitea: z.boolean(),
  args: z.array(z.string())
});

async function receiveHandoff(): Promise<z.infer<typeof handoff>> {
  if (!process.connected) throw new Error("测试 worker 缺少监督者 IPC 移交");
  return new Promise((accept, reject) => {
    const cancel = (): void => {
      clear();
      reject(new Error("测试 worker 未收到监督者移交"));
    };
    const receive = (message: unknown): void => {
      clear();
      const grant = handoff.safeParse(message);
      if (
        !grant.success ||
        !process.connected ||
        grant.data.controller !== process.ppid ||
        grant.data.worker !== process.pid
      ) {
        reject(new Error("测试 worker 的监督者或移交对象不匹配"));
      } else accept(grant.data);
    };
    const timer = setTimeout(cancel, 15_000);
    const clear = (): void => {
      clearTimeout(timer);
      process.off("disconnect", cancel);
      process.off("message", receive);
    };
    process.once("disconnect", cancel);
    process.once("message", receive);
  });
}

async function worker(grant: z.infer<typeof handoff>): Promise<void> {
  const { args, clusterId, ownerOid } = grant;
  const item = resources(grant.id, grant.withGitea);
  const urls = databaseUrls();
  const info = { url: urls.admin, clusterId, ownerOid };
  const state = { stopRequested: false, cleanupRequired: false };
  const isStopping = (): boolean => state.stopRequested;
  let child: ChildProcess | undefined;
  let lastHeartbeat = performance.now();
  let forceTimer: NodeJS.Timeout | undefined;
  let recovering = false;
  const force = (): void => {
    if (recovering) return;
    if (process.connected && performance.now() - lastHeartbeat <= 15_000) {
      process.send?.({ type: "force" }, () => undefined);
      // 连接仍在但启动器卡死时，心跳过期后由独立恢复者接管。
      setTimeout(force, 16_000);
      return;
    }
    recovering = true;
    // 启动器已经消失时，让独立恢复者先接管，再结束本次进程组并回收资源。
    const recovery = spawn(
      process.execPath,
      [
        "--experimental-transform-types",
        script,
        "--recover",
        item.id,
        clusterId,
        String(ownerOid),
        item.withGitea ? "gitea" : "database",
        String(process.pid)
      ],
      {
        cwd: root,
        detached: true,
        shell: false,
        stdio: ["ignore", "inherit", "inherit", "ipc"]
      }
    );
    recovery.once("error", (error) => {
      console.error("无法启动数据库测试恢复者：", error);
    });
    recovery.on("message", (message: unknown) => {
      if (typeof message === "object" && message !== null && "type" in message && message.type === "ready") {
        if (recovery.connected) recovery.disconnect();
      }
    });
  };
  const stop = (): void => {
    if (state.stopRequested) return;
    state.stopRequested = true;
    child?.kill("SIGTERM");
    forceTimer = setTimeout(force, 47_000);
  };
  process.on("disconnect", stop);
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, stop);
  process.on("message", (message: unknown) => {
    if (typeof message !== "object" || message === null || !("type" in message)) return;
    if (message.type === "heartbeat") lastHeartbeat = performance.now();
    if (message.type === "stop") stop();
  });
  const heartbeat = setInterval(() => {
    if (process.connected) process.send?.({ type: "heartbeat" }, () => undefined);
    if (performance.now() - lastHeartbeat > 15_000) stop();
  }, 1_000);
  if (!process.connected || process.ppid !== grant.controller) stop();
  let result = 1;
  try {
    if (
      !(await processRows()).some(
        (row) => row.pid === process.pid && row.ppid === grant.controller && row.pgid === process.pid
      )
    )
      throw new Error("测试 worker 没有监督者分配的独立进程组");
    const runtime = args[0] === "--runtime";
    const interactive = runtime && interactiveCli(args.slice(1));
    const migration = args[0] === "--migration";
    const version = args[1];
    if (
      migration &&
      (!version || !["0003", "0008", "0009", "0019", "runner"].includes(version) || args.length !== 2)
    )
      throw new Error("未知的受管迁移测试");
    const password = randomBytes(24).toString("hex");
    if (isStopping()) throw new Error("数据库测试已中止");
    await withMaintenanceConnection(info, async (admin) => {
      // 单个 simple query 原子创建两个角色并登记归属；重名会整体失败。
      // 迁移夹具只需 SET ROLE，自行建库并执行所选版本。
      const login = migration ? "NOLOGIN" : `LOGIN PASSWORD '${password}'`;
      state.cleanupRequired = true;
      await admin
        .unsafe(
          `
        CREATE ROLE "${item.appRole}" ${login};
        COMMENT ON ROLE "${item.appRole}" IS '${item.marker}';
        CREATE ROLE "${item.systemRole}" ${login};
        COMMENT ON ROLE "${item.systemRole}" IS '${item.marker}';
      `
        )
        .simple();
      if (!migration) {
        await admin.unsafe(`CREATE DATABASE "${item.database}" TEMPLATE template0`);
        await admin.unsafe(`COMMENT ON DATABASE "${item.database}" IS '${item.marker}'`);
      }
    });
    if (!migration) {
      await initialize(info, item, isStopping);
      if (isStopping()) throw new Error("数据库测试已中止");
      await createOrg(item);
    }
    if (isStopping()) throw new Error("数据库测试已中止");
    console.log(`数据库测试使用本次临时库和专属角色：${item.database}`);
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ...testDatabaseEnvironment(urls, item, password),
      NM_TEST_APP_ROLE: item.appRole,
      NM_TEST_SYSTEM_ROLE: item.systemRole,
      NM_TEST_CLUSTER_ID: info.clusterId,
      NM_TEST_MAINTENANCE_DB: decodeURIComponent(info.url.pathname.slice(1)),
      GITEA_ORG: item.org,
      GITEA_ADMIN_TOKEN: item.withGitea ? (process.env["GITEA_ADMIN_TOKEN"] ?? "") : ""
    };
    let executable = process.execPath;
    let command: string[];
    if (migration) {
      env["NM_MIGRATION_TEST_MANAGED"] = "1";
      env["NM_ISOLATED_DB_TEST"] = "1";
      executable = "bash";
      command = [join(root, `scripts/test-migration-${version}.sh`)];
    } else {
      command = runtime
        ? [join(root, "scripts/runtime-dev-check.mjs"), ...args.slice(1)]
        : [join(root, "node_modules/vitest/vitest.mjs"), "run", "--config", "vitest.db.config.ts", ...args];
    }
    child = spawn(executable, command, {
      cwd: root,
      env,
      shell: false,
      stdio: runtime ? [interactive ? "inherit" : "ignore", "inherit", "inherit", "ipc"] : "inherit"
    });
    if (runtime) {
      child.on("message", (message: unknown) => {
        if (
          typeof message === "object" &&
          message !== null &&
          "type" in message &&
          message.type === "runtime-shutdown-timeout"
        )
          force();
      });
    }
    result = await new Promise<number>((resolvePromise) => {
      child?.once("error", (error) => {
        console.error("启动数据库测试失败：", error);
        resolvePromise(1);
      });
      child?.once("exit", (code, signal) => {
        resolvePromise(signal === null ? (code ?? 1) : 1);
      });
    });
  } finally {
    // Vitest 退出不代表其派生的进程也退出；先回收进程组，之后才能删除其数据库和组织。
    if (!(await waitForGroup(process.pid, process.pid, 1_000))) {
      state.stopRequested = true;
      signalGroup(process.pid, "SIGTERM");
      if (!(await waitForGroup(process.pid, process.pid, 45_000))) {
        console.error("数据库测试子进程未退出，交由监督者强制回收。");
        force();
        await new Promise<void>(() => undefined);
      }
    }
    try {
      if (state.cleanupRequired) {
        await cleanup(info, item);
        console.log(`数据库测试专属资源已回收：${item.database}`);
      }
      if (isStopping()) result = 1;
      if (process.connected)
        await new Promise<void>((done) => {
          process.send?.({ type: "finished", result }, () => {
            done();
          });
        });
    } finally {
      clearInterval(heartbeat);
      clearTimeout(forceTimer);
      process.removeListener("disconnect", stop);
      if (process.connected) process.disconnect?.();
    }
  }
  process.exitCode = result;
}

async function controller(args: readonly string[]): Promise<void> {
  const interactive = args[0] === "--runtime" && interactiveCli(args.slice(1));
  const originalParent = process.ppid;
  const info = await target(databaseUrls().admin);
  const item = resources(randomBytes(12).toString("hex"), await needsTestGitea(args));
  await assertAvailable(info, item);
  const child = spawn(process.execPath, ["--experimental-transform-types", script, "--worker"], {
    cwd: root,
    detached: true,
    shell: false,
    stdio: [interactive ? "inherit" : "ignore", "inherit", "inherit", "ipc"]
  });
  const pgid = child.pid;
  if (!pgid) throw new Error("数据库测试监督者启动失败");
  child.send(
    {
      type: "start",
      controller: process.pid,
      worker: pgid,
      id: item.id,
      clusterId: info.clusterId,
      ownerOid: info.ownerOid,
      withGitea: item.withGitea,
      args
    },
    (error) => {
      if (error) console.error("无法将测试资源移交给 worker：", error.message);
    }
  );
  const state = { stopping: false, finished: false, interrupted: false };
  let lastHeartbeat = performance.now();
  let timer: NodeJS.Timeout | undefined;
  const stop = (): void => {
    state.interrupted = true;
    if (state.stopping) return;
    state.stopping = true;
    if (child.connected) child.send({ type: "stop" }, () => undefined);
    timer = setTimeout(() => {
      console.error("数据库测试关闭超时，强制终止本次进程组。");
      try {
        signalGroup(pgid, "SIGKILL");
      } catch (error) {
        console.error("无法强制终止数据库测试进程组：", error);
      }
    }, shutdownTimeoutMs);
  };
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, stop);
  child.on("message", (message: unknown) => {
    if (typeof message !== "object" || message === null || !("type" in message)) return;
    if (message.type === "heartbeat") lastHeartbeat = performance.now();
    if (message.type === "finished") state.finished = true;
    if (message.type === "force") {
      state.stopping = true;
      console.error("数据库测试子进程关闭超时，强制回收本次进程组。");
      signalGroup(pgid, "SIGKILL");
    }
  });
  const heartbeat = setInterval(() => {
    if (child.connected) child.send({ type: "heartbeat" }, () => undefined);
    if (process.ppid !== originalParent || performance.now() - lastHeartbeat > 15_000) stop();
  }, 1_000);
  let result = await new Promise<number>((resolvePromise) => {
    child.once("error", (error) => {
      console.error("启动数据库测试监督者失败：", error);
      resolvePromise(1);
    });
    child.once("close", (code, signal) => {
      resolvePromise(signal === null ? (code ?? 1) : 1);
    });
  });
  clearInterval(heartbeat);
  clearTimeout(timer);
  if (!state.finished) {
    result = 1;
    signalGroup(pgid, "SIGTERM");
  }
  if (!(await waitForGroup(pgid, -1, 10_000))) {
    console.error("数据库测试进程组未退出，强制终止。");
    result = 1;
    signalGroup(pgid, "SIGKILL");
    if (!(await waitForGroup(pgid, -1, 5_000))) throw new Error("数据库测试进程组未能回收");
  }
  if (!state.finished) await cleanup(info, item);
  process.exitCode = state.interrupted ? 1 : result;
}

async function recover(item: Resources, clusterId: string, ownerOid: number, group: number): Promise<void> {
  const hasParent = (): boolean => process.connected && process.ppid === group;
  if (!hasParent() || !Number.isSafeInteger(group) || group <= 1) {
    throw new Error("数据库恢复者父子关系无效");
  }
  const rows = await processRows();
  if (
    !rows.some((row) => row.pid === group && row.pgid === group) ||
    !rows.some((row) => row.pid === process.pid && row.ppid === group && row.pgid === process.pid) ||
    !hasParent()
  )
    throw new Error("无法确认数据库测试进程组归属");
  process.send?.({ type: "ready" }, () => undefined);
  signalGroup(group, "SIGKILL");
  if (!(await waitForGroup(group, -1, 10_000))) throw new Error("数据库测试进程组未能回收");
  // 进程组回收只依赖已核实的父子关系。数据库不可达也要先回收进程及其他独立资源。
  await cleanup({ url: databaseUrls().admin, clusterId, ownerOid }, item);
  console.log(`异常退出后的数据库测试资源已回收：${item.database}`);
}

const args = process.argv.slice(2);
if (args[0] === "--worker") {
  if (args.length !== 1) throw new Error("测试 worker 只接受监督者 IPC 移交");
  await worker(await receiveHandoff());
} else if (args[0] === "--recover") {
  const [, id, cluster, owner, scope, group] = args;
  const ownerOid = Number(owner);
  if (
    !id ||
    !cluster ||
    !Number.isSafeInteger(ownerOid) ||
    ownerOid <= 0 ||
    !group ||
    !["gitea", "database"].includes(scope ?? "")
  )
    throw new Error("数据库测试恢复参数不完整");
  await recover(resources(id, scope === "gitea"), cluster, ownerOid, Number(group));
} else {
  await controller(args);
}
