/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在已锁定的 Linux 无根引擎上运行独立数据层检查，逐事务核实迁移归属并清退本轮资源。
 */
import { randomBytes } from "node:crypto";
import { readFileSync, lstatSync, realpathSync, writeFileSync, unlinkSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { homedir, networkInterfaces } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import postgres from "postgres";
import { createValkeyClient } from "../../packages/core/src/adapters/valkey/client.ts";
import { digest } from "../native/package.ts";
import { migrateFixture } from "../lib/test-migrations.ts";
import { mapMigrationRoles, testRoles } from "../lib/test-role-map.mjs";
import { runTestMigration, verifyTestAdmin } from "../lib/test-database-target.ts";
import { checkOwnership, dataPlan, images, services, tag, type Service } from "./data-plan.ts";
import { guard, resources } from "./lab.ts";
import { seedAuthors, seedRepositories } from "./seed.ts";
import { pin, publicCert, trial } from "./live-link.ts";
import { serverIdentity } from "./server-identity.ts";
import {
  disabledRows,
  loadHistory,
  referenceHash,
  references,
  restoreHistory,
  saveHistory
} from "./removal-history.ts";
import { runOrigin, runBatch } from "./origin-control.ts";
import { pack } from "./batch-policy.ts";

const root = join(homedir(), "nm348-lab");
const config = join(root, "docker-tools");
const uid = process.getuid?.();
const socket = "/run/user/" + String(uid) + "/nm348-engine/engine.sock";
const pending = join(root, "data-run.json");
let stage = "identity";
const scope =
  z.enum(["fixtures", "origin", "pairing", "e03"]).safeParse(process.argv[5]).data ?? "empty-data";
function exchange(run: string, writer: string) {
  const dir = join(root, "e03-" + trial.parse(run));
  const stat = lstatSync(dir);
  guard(stat.isDirectory() && stat.uid === uid && (stat.mode & 0o077) === 0 && realpathSync(dir) === dir);
  const certificate = (name: string) => {
    const path = join(dir, name + ".pem");
    const file = lstatSync(path);
    guard(file.isFile() && file.uid === uid && file.size <= 4096);
    return publicCert.parse(readFileSync(path, "utf8").trim());
  };
  const a = certificate("a"),
    b = certificate("b");
  guard(pin(a) !== pin(b));
  const path = join(dir, "verifier-ms");
  const file = lstatSync(path);
  guard(
    file.isFile() &&
      file.uid === uid &&
      file.nlink === 1 &&
      (file.mode & 0o077) === 0 &&
      file.size > 0 &&
      file.size <= 16
  );
  const { cert, key } = serverIdentity(run, writer, readFileSync(path, "utf8"));
  writeFileSync(join(dir, "server.pem"), cert, { flag: "wx", mode: 0o600, flush: true });
  return { a, b, cert, key, client: z.ipv4().parse(process.env["NM_E03_CLIENT"]) };
}
function docker(args: string[], input?: string) {
  const p = spawnSync(join(config, "bin/docker"), ["--host", "unix://" + socket, ...args], {
    cwd: root,
    timeout: 155000,
    killSignal: "SIGKILL",
    encoding: "utf8",
    input,
    env: {
      NODE_ENV: "test",
      PATH: join(config, "bin") + ":/usr/bin:/bin",
      HOME: homedir(),
      DOCKER_CONFIG: config,
      COMPOSE_DISABLE_ENV_FILE: "1"
    }
  });
  // 仅保留固定阶段和退出状态，错误流可能含插值后的连接信息。
  if (p.status !== 0) throw Error("Docker 调用失败");
  return p.stdout.trim();
}
function rows(output: string) {
  return output ? output.split("\n") : [];
}
function identity() {
  const [uuid, address, hostKey] = z
    .tuple([z.uuid(), z.ipv4(), z.string().regex(/^[0-9a-f]{64}$/u)])
    .parse(process.argv.slice(2, 5));
  const dir = lstatSync(root);
  guard(process.platform === "linux" && uid && realpathSync(root) === root);
  guard(dir.isDirectory() && dir.uid === uid && (dir.mode & 0o077) === 0);
  guard(readFileSync("/etc/machine-id", "utf8").trim() === uuid.replaceAll("-", ""));
  guard(
    Object.values(networkInterfaces()).some((list) => list?.some((x) => !x.internal && x.address === address))
  );
  guard(
    digest(
      readFileSync("/etc/ssh/ssh_host_ed25519_key.pub", "utf8").trim().split(/\s+/u).slice(0, 2).join(" ")
    ) === hostKey
  );
  const s = lstatSync(socket);
  guard(s.isSocket() && s.uid === uid);
  stage = "engine";
  guard(docker(["info", "--format", "{{.DockerRootDir}}"]) === join(root, "engine/store"));
  guard(docker(["info", "--format", "{{.SecurityOptions}}"]).includes("name=rootless"));
  guard(Number(docker(["info", "--format", "{{.ServerVersion}}"]).split(".")[0]) >= 28);
}
function inventory(run?: string) {
  const counts: number[] = [];
  for (const kind of ["container", "network", "volume"]) {
    const filter = kind === "network" ? ["--filter", "type=custom"] : [];
    const ids = rows(docker([kind, "ls", ...(kind === "container" ? ["-a"] : []), "-q", ...filter]));
    for (const id of ids) {
      // 独占引擎不接管其他容器。即使有同名项目，缺运行标签也不执行 down。
      guard(run);
      const field = kind === "container" ? "Config.Labels" : "Labels";
      const labels = docker([kind, "inspect", "--format", "{{json ." + field + "}}", id]);
      checkOwnership(run, z.record(z.string(), z.string()).parse(JSON.parse(labels)));
    }
    counts.push(ids.length);
  }
  return counts.join("/");
}
function ensureImage(name: Service) {
  const id = "sha256:" + images[name];
  const inspect = ["image", "inspect", "--format", "{{.Id}} {{.Os}} {{.Architecture}}"];
  guard(docker([...inspect, id]) === id + " linux amd64");
  const current = docker(["image", "ls", "--no-trunc", "-q", tag(name)]);
  guard(!current || current === id);
  if (!current) docker(["image", "tag", id, tag(name)]);
  guard(docker([...inspect, tag(name)]) === id + " linux amd64");
}
type Plan = ReturnType<typeof dataPlan>;
function compose(plan: Plan, ...args: string[]) {
  return docker(["compose", "--project-name", plan.spec.name, "-f", "-", ...args], JSON.stringify(plan.spec));
}
function checkService(plan: Plan, name: Service) {
  const id = compose(plan, "ps", "-q", name);
  guard(/^[a-f0-9]{12,64}$/u.test(id));
  const inspect = (format: string) => docker(["inspect", "--format", format, id]);
  guard(inspect("{{.State.Health.Status}} {{.HostConfig.Privileged}}") === "healthy false");
  guard(inspect("{{.Image}}") === "sha256:" + images[name]);
  const ports = plan.spec.services[name].ports;
  const port = ports[0];
  guard(port && docker(["port", id]) === String(port.target) + "/tcp -> 127.0.0.1:" + port.published);
  const mounts = z
    .array(z.object({ Type: z.literal("volume"), Name: z.string() }))
    .parse(JSON.parse(inspect("{{json .Mounts}}")));
  guard(mounts.length === plan.spec.services[name].volumes.length);
  for (const mapping of plan.spec.services[name].volumes) {
    const [volume] = mapping.split(":");
    guard(volume && mounts.some((m) => m.Name === plan.spec.name + "_" + volume));
  }
  return id;
}
async function checkValkey(plan: Plan, run: string, port: number) {
  const cache = checkService(plan, "valkey");
  // 通过产品适配器写回环端口，再由本轮容器内部核实确实落在该实例。
  const silent = () => undefined;
  const client = await createValkeyClient(
    { url: "redis://:" + plan.secrets.valkey + "@127.0.0.1:" + String(port) },
    { logger: { info: silent, warn: silent, error: silent } }
  );
  try {
    guard((await client.ping()) === "PONG");
    guard(await client.setNxPx(run, "test", 30000));
    guard(docker(["exec", cache, "valkey-cli", "GET", run]) === "test");
  } finally {
    await client.close();
  }
}
function database(plan: Plan, run: string, port: number, id: string) {
  const user = "nm_fixture";
  const marker = "narrative-maestro-test:" + run;
  const clusterId = docker([
    "exec",
    id,
    "psql",
    "-XAt",
    "-v",
    "ON_ERROR_STOP=1",
    "-U",
    user,
    "-d",
    plan.db,
    "-c",
    "SELECT system_identifier FROM pg_control_system()"
  ]);
  guard(/^\d+$/u.test(clusterId));
  const sql = postgres({
    host: "127.0.0.1",
    port,
    username: user,
    password: plan.secrets.postgres,
    database: plan.db,
    max: 1,
    connect_timeout: 6,
    onnotice: () => undefined
  });
  return { sql, expected: { database: plan.db, user, clusterId, marker } };
}
async function migrate(
  plan: Plan,
  run: string,
  port: number,
  id: string,
  prior: ReturnType<typeof loadHistory>
) {
  stage = "cluster";
  const { sql, expected } = database(plan, run, port, id);
  const { marker } = expected;
  try {
    stage = "database-mark";
    await sql.begin(async (tx) => {
      await verifyTestAdmin(tx, {
        database: expected.database,
        user: expected.user,
        clusterId: expected.clusterId
      });
      await tx.unsafe("COMMENT ON DATABASE " + plan.db + " IS '" + marker + "'");
    });
    const { appRole, systemRole } = resources(run);
    const roles = testRoles(appRole, systemRole);
    let sequence = 0;
    stage = "ledger";
    await migrateFixture(
      join(root, "runtime59/packages/core/migrations"),
      (apply) => runTestMigration(sql, expected, apply),
      (source) => {
        stage = "migration-" + String(++sequence);
        return mapMigrationRoles(source, roles);
      },
      () => false
    );
    stage = "role-check";
    // 0001 将业务角色置于 RLS 下，维护角色允许跨租户引导。两者均不得是管理员。
    const [summary] = await sql<
      { n: number; restricted: number; matched: number; age: boolean; pg16: boolean }[]
    >`SELECT count(*)::int AS n,
      current_setting('server_version_num')::int / 10000 = 16 AS pg16,
      (SELECT count(*)::int FROM pg_roles WHERE rolname IN (${appRole},${systemRole}) AND NOT rolsuper AND NOT rolbypassrls) AS restricted,
      (SELECT count(*)::int FROM pg_roles WHERE NOT rolsuper AND NOT rolcreatedb AND NOT rolcreaterole
        AND ((rolname=${appRole} AND NOT rolbypassrls) OR (rolname=${systemRole} AND rolbypassrls))) AS matched,
      EXISTS (SELECT FROM pg_extension WHERE extname='age') AS age
      FROM nm_meta.schema_migrations`;
    console.log(JSON.stringify({ run, summary }));
    guard(
      summary?.n === 59 && summary.restricted === 1 && summary.matched === 2 && summary.age && summary.pg16
    );
    if (scope !== "empty-data") {
      if (scope === "e03" || scope === "pairing") {
        stage = "history-restore";
        await runTestMigration(sql, expected, (tx) => restoreHistory(tx, prior));
        console.log("DISABLED_RESTORED", prior?.rows.length ?? 0);
      }
      stage = "tenant-seed";
      return { seed: await seedAuthors(sql, expected, run, port), cluster: expected.clusterId };
    }
    return undefined;
  } finally {
    await sql.end({ timeout: 2 });
  }
}

const claim = z.strictObject({
  paired: z.literal(true).optional(),
  run: z.string().regex(/^[a-f0-9]{24}$/u),
  ports: z.strictObject({ postgres: z.int(), valkey: z.int(), gitea: z.int() })
});
function cleanup(plan: Plan, run: string) {
  guard(claim.parse(JSON.parse(readFileSync(pending, "utf8"))).run === run);
  inventory(run);
  compose(plan, "down", "--volumes", "--timeout", "12");
  guard(inventory() === "0/0/0");
  guard(claim.parse(JSON.parse(readFileSync(pending, "utf8"))).run === run);
  unlinkSync(pending);
  console.log(JSON.stringify({ run, cleanup: "passed", remaining: "0/0/0" }));
}
async function test() {
  identity();
  if (process.argv[5] === "recover") {
    stage = "recover";
    const row = claim.parse(JSON.parse(readFileSync(pending, "utf8")));
    guard(!row.paired && process.argv.length === 7 && row.run === process.argv[6]);
    cleanup(dataPlan(row.run, row.ports), row.run);
    return;
  }
  guard(process.argv.length === 5 || (scope !== "empty-data" && process.argv.length === 6));
  stage = "empty";
  guard(inventory() === "0/0/0");
  for (const name of services) {
    stage = "image-" + name;
    ensureImage(name);
  }
  const run = scope === "e03" ? trial.parse(process.env["NM_E03_RUN"]) : randomBytes(12).toString("hex");
  stage = "history-read";
  const machine = z.uuid().parse(process.argv[2]);
  const prior = scope === "e03" || scope === "pairing" ? loadHistory(root, machine) : undefined;
  guard(prior?.run !== run);
  let releasable = true;
  const ports = { postgres: 15432, valkey: 16379, gitea: 13001 };
  const plan = dataPlan(run, ports);
  stage = "reserve";
  writeFileSync(pending, JSON.stringify({ run, ports, paired: scope === "e03" ? true : undefined }), {
    flag: "wx",
    mode: 0o600,
    flush: true
  });
  console.log(JSON.stringify({ run, scope, step: "reserve" }));
  try {
    stage = "compose";
    compose(plan, "config", "--quiet");
    stage = "up";
    compose(plan, "up", "--wait", "--wait-timeout", "120", "--pull", "never", "--no-build");
    stage = "ownership";
    guard(inventory(run) === "3/1/4");
    console.log(JSON.stringify({ run, step: "owned", resources: "3/1/4" }));
    stage = "postgres";
    const pg = checkService(plan, "postgres");
    stage = "valkey";
    await checkValkey(plan, run, ports.valkey);
    stage = "gitea";
    const gitea = checkService(plan, "gitea");
    const health = await fetch("http://127.0.0.1:" + String(ports.gitea) + "/api/healthz", {
      redirect: "error",
      signal: AbortSignal.timeout(6000)
    });
    guard(health.ok);
    await health.body?.cancel();
    stage = "migrations";
    const migrated = await migrate(plan, run, ports.postgres, pg, prior);
    if (migrated) {
      const { seed, cluster } = migrated;
      stage = "git-user";
      const username = "lab" + run;
      const cli = ["exec", gitea, "gitea", "admin", "user"];
      docker([
        ...cli,
        "create",
        "--username",
        username,
        "--random-password",
        "--email",
        username + "@example.invalid",
        "--must-change-password=false"
      ]);
      stage = "git-token";
      const token = docker([
        ...cli,
        "generate-access-token",
        "--username",
        username,
        "--token-name",
        "nm-lab",
        "--scopes",
        "write:organization,write:repository",
        "--raw"
      ]);
      guard(/^[0-9a-f]{40}$/u.test(token));
      stage = "git-repos";
      await seedRepositories(run, seed.data, ports.gitea, token);
      console.log(JSON.stringify({ run, tenants: 2, books: 3, privateRepos: 3, visible: [2, 1] }));
      if (scope === "origin" || scope === "pairing" || scope === "e03") {
        stage = "origin";
        const home = "/home/nm-lab-writer";
        const release = home + "/nm348-e02-ff2";
        // 只向服务账号的固定入口交付当轮应用连接。数据库管理员、Docker 和宿主环境不随行。
        stage = "certificate";
        const tls = scope === "e03" ? exchange(run, z.ipv4().parse(process.argv[3])) : undefined;
        stage = "origin";
        releasable = !tls;
        const args = [
          "-n",
          "-H",
          "-u",
          "nm-lab-writer",
          "--",
          "/usr/bin/env",
          "-i",
          "HOME=" + home,
          "LANG=C.UTF-8",
          "PATH=/usr/bin:/bin",
          "PLAYWRIGHT_BROWSERS_PATH=" + release + "/pw",
          "XDG_DATA_HOME=" + release + "/share",
          release + "/node-v26.15.1-linux-x64/bin/node",
          release + (tls ? "/runtime59/origin-" + run + ".mjs" : "/runtime59/origin-live.mjs")
        ];
        const history = references.parse(prior?.rows ?? []);
        const batch = tls ? process.env["NM_E03_BATCH"] : undefined;
        const options =
          batch === undefined
            ? undefined
            : pack.extend({ workbench: z.boolean().optional() }).parse(JSON.parse(batch));
        const input = JSON.stringify({
          ...seed,
          ...(options?.workbench && { workbench: true }),
          run,
          cache: plan.secrets.valkey,
          token,
          writer: process.argv[3],
          pair: scope === "pairing" || !!tls,
          tls,
          prior: tls || scope === "pairing" ? history : undefined
        });
        if (tls) {
          const who = (k: "a" | "b") => ({ account: seed.data[k].account, tenant: seed.data[k].tenant });
          if (options) console.log("BATCH: waiting for verified desktops and origin");
          const result = options
            ? await runBatch(
                {
                  run,
                  pack: { build: options.build, round: options.round, sha256: options.sha256 },
                  a: who("a"),
                  b: who("b")
                },
                input
              )
            : await runOrigin([...args, "--exchange"], input, referenceHash(history));
          stage = "history-save";
          guard(checkService(plan, "postgres") === pg);
          const { sql, expected } = database(plan, run, ports.postgres, pg);
          try {
            guard(expected.clusterId === cluster);
            const rows = await sql.begin("isolation level repeatable read read only", async (tx) => {
              await verifyTestAdmin(tx, expected);
              return await disabledRows(tx);
            });
            saveHistory(root, machine, run, prior, rows, result.hash);
            console.log("DISABLED_VERIFIED", rows.length);
          } finally {
            await sql.end({ timeout: 2 });
          }
          // 73 表示业务失败，但仍需同样的归属核查、人工确认和归档。其余异常保留隔离卷。
          releasable = true;
          stage = "business";
          guard(result.status === 0);
        } else {
          const p = spawnSync("/usr/bin/sudo", args, {
            cwd: "/",
            input,
            stdio: ["pipe", "inherit", "inherit"],
            timeout: 900000
          });
          guard(p.status === 0);
        }
      }
    }
    console.log(JSON.stringify({ run, services: 3, volumes: 4, migrations: 59, roles: 2, scope }));
  } finally {
    const previous = stage;
    stage = "cleanup";
    if (releasable) cleanup(plan, run);
    else console.error("QUARANTINED", run);
    stage = previous;
  }
}
try {
  await test();
} catch (error) {
  const code = error instanceof Error && "code" in error ? error.code : undefined;
  const reason = typeof code === "string" && /^[A-Z0-9_]{3,24}$/u.test(code) ? code : undefined;
  console.error(JSON.stringify({ scope, failed: stage, reason }));
  process.exitCode = 1;
}
