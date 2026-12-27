/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在测试进程组内运行真实 API/Web 并等待它们关闭。
 */
import { spawn } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { interactiveCli } from "./lib/cli-input-mode.mjs";
import { cancelledDuringStartup } from "./lib/process-group.mjs";
import {
  managedNextEnvironment,
  nextOriginFromLogs,
  prepareTestWebApp,
  testWebAppParent
} from "./lib/next-options.mjs";
import { cleanupTestDirectory } from "./lib/test-directories.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const profile = process.argv[2] ?? "smoke";
const cliAudit = profile === "cli-m1" || profile === "cli-activity";
const noModels = cliAudit || profile === "handwrite";
const interactive = interactiveCli(process.argv.slice(2));
/** @param {string[]} names */
function selectedEnvironment(names) {
  /** @type {Record<string,string>} */
  const selected = {};
  for (const name of names) {
    const value = process.env[name];
    if (value !== undefined) selected[name] = value;
  }
  return selected;
}
/** @type {NodeJS.ProcessEnv} */
const plain = noModels
  ? {
      ...selectedEnvironment(["PATH", "HOME", "TMPDIR", "TZ", "LANG", "LC_ALL"]),
      NEXT_TELEMETRY_DISABLED: "1",
      NODE_ENV: "development"
    }
  : process.env;
const storage = noModels
  ? selectedEnvironment(["SYSTEM_DATABASE_URL", "GITEA_BASE_URL", "GITEA_ADMIN_TOKEN", "GITEA_ORG"])
  : {};
/** @type {NodeJS.ProcessEnv} */
const apiEnv = noModels
  ? { ...plain, ...storage, ...selectedEnvironment(["APP_DATABASE_URL", "VALKEY_URL"]), NODE_ENV: "test" }
  : process.env;
/** @type {NodeJS.ProcessEnv} */
const checkEnv = noModels
  ? {
      ...plain,
      ...storage,
      ...selectedEnvironment([
        "NM_TEST_APP_ROLE",
        "NM_TEST_CLUSTER_ID",
        "DATABASE_URL",
        "CHAPTERS_E2E_CHROME"
      ]),
      NODE_ENV: "test"
    }
  : process.env;
const match = /^nm_test_app_([a-f0-9]{24})$/u.exec(process.env["NM_TEST_APP_ROLE"] ?? "");
if (!match?.[1]) throw new Error("运行时检查必须使用本次专属测试资源");
const leaf = `nm-runtime-${match[1]}`;
const outputParent = testWebAppParent(root);
const output = join(outputParent, leaf);
const ownerMarker = `narrative-maestro-test:${match[1]}`;
await mkdir(outputParent, { recursive: true });
await mkdir(output);
await writeFile(join(output, ".nm-test-owner"), ownerMarker, {
  flag: "wx",
  mode: 0o600
});

/** @type {{child: import("node:child_process").ChildProcess, closed: Promise<number>}[]} */
const children = [];
let stopping = false;
let failed = false;
/** @type {NodeJS.Timeout | undefined} */
let stopTimer;
/** @param {string} name @param {string[]} args @param {string} cwd @param {NodeJS.ProcessEnv} env */
function start(name, args, cwd, env) {
  if (stopping || failed) throw new Error("运行时服务启动已取消");
  const audited = noModels && name === "API";
  const command = audited
    ? [
        "--permission",
        ...[
          "node_modules",
          "apps/api",
          "packages",
          "package.json",
          "scripts/runtime-api.ts",
          "scripts/lib"
        ].map((path) => "--allow-fs-read=" + join(root, path)),
        ...args,
        "--audit-cli"
      ]
    : args;
  const child = spawn(process.execPath, command, {
    cwd,
    env,
    shell: false,
    stdio: audited ? ["ignore", "pipe", "inherit", "ipc", "pipe"] : ["ignore", "pipe", "inherit", "ipc"]
  });
  let report = "";
  if (audited)
    child.stdio[4]?.on("data", (chunk) => {
      report = (report + String(chunk)).slice(0, 128);
    });
  let origin = "";
  let outputTail = "";
  child.stdout?.on("data", (chunk) => {
    if (!noModels) process.stdout.write(chunk);
    if (name === "Web" && !origin) {
      outputTail = (outputTail + String(chunk)).slice(-8_192);
      origin = nextOriginFromLogs(outputTail) ?? "";
    }
  });
  child.on("message", (message) => {
    if (
      name === "API" &&
      typeof message === "object" &&
      message !== null &&
      "type" in message &&
      message.type === "api-listening" &&
      "port" in message &&
      typeof message.port === "number" &&
      Number.isInteger(message.port) &&
      message.port > 0 &&
      message.port <= 65_535
    )
      origin = `http://127.0.0.1:${String(message.port)}`;
  });
  /** @type {Promise<number>} */
  const closed = new Promise((resolvePromise) => {
    child.once("error", (error) => {
      console.error(`${name} 启动失败：`, error);
      failed = true;
    });
    child.once("close", (code, signal) => {
      const verified = !audited || report === "ready\nmodel=0 child=0\n";
      if (!verified) console.error("API 未能证明模型调用和子进程均为零");
      if (audited && verified) console.log("隔离 API 退出核对通过，模型计划及调用 0，派生进程 0。");
      const ok = verified && stopping && (code === 0 || cancelledDuringStartup(child, origin !== "", signal));
      if (!ok) {
        failed = true;
        console.error(`${name} 异常退出（code=${String(code)} signal=${String(signal)}）。`);
      }
      resolvePromise(ok ? 0 : 1);
    });
  });
  children.push({ child, closed });
  return () => (!audited || report.startsWith("ready\n") ? origin : "");
}
function stop() {
  if (stopping) return;
  stopping = true;
  stopTimer = setTimeout(() => {
    failed = true;
    console.error("运行时服务关闭超时，通知监督者回收进程组。");
    if (process.connected) process.send?.({ type: "runtime-shutdown-timeout" }, () => undefined);
    for (const { child } of children)
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }, 50_000);
  for (const { child } of children)
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
}
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, stop);

const deadline = performance.now() + 90_000;
let lastProbe = "等待服务绑定端口";
async function waitForService() {
  if (failed || stopping) throw new Error("运行时服务在就绪前退出");
  if (performance.now() >= deadline) throw new Error(`等待运行时服务超时，${lastProbe}`);
  await new Promise((done) => setTimeout(done, 100));
}

try {
  const webDirectory = join(root, "apps/web");
  await prepareTestWebApp(webDirectory, output);
  await mkdir(join(output, "public"), { recursive: true });
  await writeFile(join(output, "public/nm-runtime-owner.txt"), ownerMarker);
  if (stopping) throw new Error("运行时检查已中止");
  const cli = cliAudit || ["cli-pair", "cli-results", "cli-catalog", "cli-history"].includes(profile);
  const browser = profile === "handwrite" || profile === "chapters" || profile === "m1" || cli;
  const switches = { LOCAL_CLI_ENABLED: cli ? "true" : "false" };
  // 只有受管浏览器检查需要登录。每轮生成独立作者，凭据只传给 API 和检查进程。
  const actor = browser
    ? {
        AUTH_DEV_CREDENTIALS_ENABLED: "true",
        DEV_AUTH_EMAIL: `chapters-${match[1]}@example.test`,
        DEV_AUTH_NAME: "验收作者",
        DEV_AUTH_PASSWORD: crypto.randomUUID()
      }
    : {};
  const apiOrigin = start(
    "API",
    ["--experimental-transform-types", join(root, "scripts/runtime-api.ts")],
    root,
    { ...apiEnv, ...actor, ...switches }
  );
  while (!apiOrigin()) await waitForService();
  const api = apiOrigin();
  // 同一租户内书名唯一。用第二个受管登录入口验证两位作者各自的同名作品。
  /** @type {Record<string, string>} */
  const second = {};
  if (cli) {
    const credentials = {
      ...actor,
      DEV_AUTH_EMAIL: `other-${match[1]}@example.test`,
      DEV_AUTH_PASSWORD: crypto.randomUUID()
    };
    const peer = start(
      "API",
      ["--experimental-transform-types", join(root, "scripts/runtime-api.ts")],
      root,
      {
        ...apiEnv,
        ...credentials,
        LOCAL_CLI_ENABLED: "false"
      }
    );
    while (!peer()) await waitForService();
    second["NM_PEER_API"] = peer();
    second["NM_PEER_PASSWORD"] = credentials.DEV_AUTH_PASSWORD;
  }
  const env = { ...plain, ...switches, WEB_API_PROXY_TARGET: api, NM_RUNTIME_API_URL: api };
  const webOrigin = start(
    "Web",
    [join(webDirectory, "node_modules/next/dist/bin/next"), "dev", "--hostname", "127.0.0.1", "--port", "0"],
    output,
    managedNextEnvironment(env)
  );
  while (!webOrigin()) await waitForService();
  const web = webOrigin();
  while (true) {
    await waitForService();
    try {
      const [apiResponse, marker, webResponse] = await Promise.all([
        fetch(`${api}/healthz`, { signal: AbortSignal.timeout(2_000) }),
        fetch(`${web}/nm-runtime-owner.txt`, { signal: AbortSignal.timeout(2_000) }),
        fetch(web, { signal: AbortSignal.timeout(2_000) })
      ]);
      lastProbe = `最近探测 HTTP 状态（API / 实例标记 / Web）为 ${apiResponse.status} / ${marker.status} / ${webResponse.status}`;
      await webResponse.body?.cancel();
      const markerText = await marker.text();
      /** @type {unknown} */
      const health = await apiResponse.json();
      if (
        apiResponse.status === 200 &&
        typeof health === "object" &&
        health !== null &&
        "ok" in health &&
        health.ok === true &&
        "service" in health &&
        health.service === "narrative-maestro-api" &&
        marker.status === 200 &&
        markerText === ownerMarker &&
        webResponse.status === 200 &&
        children.every(({ child }) => child.exitCode === null && child.signalCode === null)
      )
        break;
    } catch (error) {
      lastProbe = error instanceof Error ? error.name : "未取得探测响应";
    }
    await new Promise((done) => setTimeout(done, 400));
  }
  if (stopping || failed) throw new Error("运行时探测已取消");
  const check = spawn(
    process.execPath,
    browser
      ? [
          "--experimental-transform-types",
          join(
            root,
            "scripts/e2e",
            interactive ? "cli-interactive.ts" : cli ? profile + ".ts" : "chapters.ts"
          ),
          profile
        ]
      : [join(root, "scripts/runtime-check.mjs"), "--profile", profile],
    {
      cwd: root,
      env: {
        ...checkEnv,
        WEB_API_PROXY_TARGET: api,
        ...actor,
        ...second,
        NM_RUNTIME_WEB_URL: web,
        NM_RUNTIME_API_URL: api,
        ...switches
      },
      shell: false,
      stdio: "inherit"
    }
  );
  /** @type {Promise<number>} */
  const checked = new Promise((resolvePromise) => {
    check.once("error", (error) => {
      console.error("运行时检查启动失败：", error);
      resolvePromise(1);
    });
    check.once("close", (code) => resolvePromise(code ?? 1));
  });
  children.push({ child: check, closed: checked });
  if ((await checked) !== 0 || stopping) failed = true;
} catch (error) {
  console.error("运行时检查失败：", error);
  failed = true;
} finally {
  stop();
  const statuses = await Promise.all(children.map(({ closed }) => closed));
  clearTimeout(stopTimer);
  if (statuses.some((code) => code !== 0)) failed = true;
  await cleanupTestDirectory(output, ownerMarker);
}
process.exitCode = failed ? 1 : 0;
