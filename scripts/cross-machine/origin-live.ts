/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：串行启动双租户原站和 API，仅向当轮已认证的桌面交付测试码，等待本机确认回收。
 */
import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { readFileSync, lstatSync, realpathSync } from "node:fs";
import { userInfo, homedir } from "node:os";
import { join } from "node:path";
import { closeServices, free, live, supervise } from "./workbench-service.ts";
import { watchTermination, closeOnAbort } from "./batch-lifetime.ts";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { actors, dataset, verifyDataset } from "./fixture.ts";
import { launchOriginBrowser, registrarReady } from "./origin-browser.ts";
import { originSetup, originCodes } from "./pages.ts";
import { guard, resources } from "./lab.ts";
import {
  awaitRemoval,
  business,
  confirmOwner,
  connectDesktops,
  observe,
  credentials,
  requireFreshInstance,
  registry
} from "./origin-exchange.ts";
import { identifiers } from "./live-link.ts";
import { references, type Refs } from "./removal-history.ts";
import { receive } from "./origin-control.ts";
import { paired, requireStopped, type Proof } from "./batch-policy.ts";
import { apiPhase, exerciseStages, productionWeb, runEditor, site } from "./workbench-stages.ts";
import { pauseRound, resumeRound, verifyRevoked } from "./workbench-evidence.ts";

const root = join(homedir(), "nm348-e02-ff2");
const apps = join(root, "runtime59/apps");
const loopback = "http://127.0.0.1:";
const webPort = 13480;
const apiPort = 13481;
const stopped = new AbortController();
const controlled = process.argv[2] === "--batch" || process.argv[2] === "--exchange";
const unwatch = watchTermination(stopped, controlled ? process.stdin : undefined);
let step = "identity";
const outcome = { cleared: false };
const input = z.strictObject({
  workbench: z.literal(true).optional(),
  tls: credentials.optional(),
  prior: references.optional(),
  run: z.string().regex(/^[a-f0-9]{24}$/u),
  data: dataset,
  activation: z.strictObject({
    a: z.string().regex(/^[a-zA-Z0-9_-]{22}$/u),
    b: z.string().regex(/^[a-zA-Z0-9_-]{22}$/u)
  }),
  appUrl: z.string(),
  systemUrl: z.string(),
  token: z.string().regex(/^[0-9a-f]{40}$/u),
  cache: z.string().regex(/^[0-9a-f]{64}$/u),
  writer: z.ipv4(),
  pair: z.boolean()
});
function validateUrl(url: string, user: string, database: string) {
  const value = new URL(url);
  guard(
    /^[0-9a-f]{64}$/u.test(value.password) &&
      url === "postgres://" + user + ":" + value.password + "@127.0.0.1:15432/" + database
  );
}
async function service(dir: "api" | "web", extra: NodeJS.ProcessEnv) {
  stopped.signal.throwIfAborted();
  const api = dir === "api";
  const port = api ? apiPort : webPort;
  step = dir + "-port";
  await free(port);
  stopped.signal.throwIfAborted();
  step = dir + "-start";
  const proc = spawn(
    process.execPath,
    api
      ? ["--import", "tsx", "src/server.ts"]
      : ["node_modules/next/dist/bin/next", "start", "--hostname", "127.0.0.1", "--port", String(port)],
    {
      cwd: join(apps, dir),
      detached: true,
      stdio: "ignore",
      env: {
        PATH: join(root, "node-v26.15.1-linux-x64/bin") + ":/usr/bin:/bin",
        HOME: homedir(),
        LANG: "C.UTF-8",
        NEXT_TELEMETRY_DISABLED: "1",
        ...extra
      }
    }
  );
  await once(proc, "spawn");
  const close = supervise(proc, port, api, extra);
  try {
    const until = performance.now() + 90000;
    while (performance.now() < until) {
      stopped.signal.throwIfAborted();
      guard(live(proc));
      const response = await fetch(loopback + String(port) + (api ? "/healthz" : "/login"), {
        redirect: "error",
        signal: AbortSignal.any([stopped.signal, AbortSignal.timeout(30000)])
      }).catch(() => undefined);
      if (response) {
        try {
          guard(response.ok && live(proc));
          if (api)
            z.object({ ok: z.literal(true), service: z.literal("narrative-maestro-api") }).parse(
              await response.json()
            );
          else guard((await response.text()).includes("/_next/"));
          stopped.signal.throwIfAborted();
          return close;
        } finally {
          await response.body?.cancel().catch(() => undefined);
        }
      }
      await delay(250, undefined, { signal: stopped.signal });
    }
    throw Error();
  } catch (error) {
    await close();
    throw error;
  }
}
async function main() {
  const uid = process.getuid?.();
  const { username, gid } = userInfo();
  guard(process.platform === "linux" && username === "nm-lab-writer" && uid && gid > 0);
  if (process.argv[2] === "--batch")
    guard(uid === 1001 && gid === 1001 && process.getgroups?.().every((g) => g === gid));
  guard(realpathSync(root) === root && lstatSync(root).uid === uid);
  guard(process.execPath === join(root, "node-v26.15.1-linux-x64/bin/node"));
  step = "input";
  const batch = process.argv[2] === "--batch";
  const exchange = batch || process.argv[2] === "--exchange";
  const raw = exchange
    ? await receive(process.stdin.iterator({ destroyOnReturn: false }), 2 * 1024 * 1024)
    : readFileSync(0, "utf8");
  const settings = input.parse(JSON.parse(raw));
  guard(exchange === !!settings.tls && settings.pair === !!settings.prior);
  const workbench = settings.workbench === true;
  if (workbench)
    guard(
      batch &&
        settings.pair &&
        settings.writer === "192.168.0.164" &&
        settings.tls?.client === "192.168.0.168"
    );
  let history: Refs = settings.prior ?? [];
  const { run, data, writer } = settings;
  if (batch)
    guard(
      settings.tls?.client === process.env["NM_BATCH_CLIENT"] &&
        writer === process.env["NM_BATCH_WRITER"] &&
        run === process.env["NM_BATCH_RUN"]
    );
  if (settings.pair) {
    step = "registry";
    requireFreshInstance(history);
  }
  const { appRole, systemRole, org, database } = resources(run);
  validateUrl(settings.appUrl, appRole, database);
  validateUrl(settings.systemUrl, systemRole, database);
  verifyDataset({ run }, data);
  guard(!settings.tls || settings.pair);
  const runtime = {
    PORT: String(apiPort),
    APP_DATABASE_URL: settings.appUrl,
    SYSTEM_DATABASE_URL: settings.systemUrl,
    VALKEY_URL: "redis://:" + settings.cache + "@127.0.0.1:16379",
    GITEA_ADMIN_TOKEN: settings.token,
    GITEA_ORG: org,
    GITEA_BASE_URL: loopback + "13001"
  };
  const common = { ...runtime, ...apiPhase("production", settings.pair) };
  const ids = new Map<string, string>();
  const proofs = new Map<string, Proof>();
  let stopBusiness: (() => Promise<void>) | undefined;
  let desktops: Awaited<ReturnType<typeof connectDesktops>> | undefined;
  const stopWeb = await service("web", productionWeb(settings.pair));
  try {
    if (settings.tls) {
      step = "desktops";
      console.error("WAITING_FOR_WINDOWS");
      desktops = await connectDesktops(run, writer, settings.tls, stopped);
      console.error("WINDOWS_READY");
    }
    for (const key of actors) {
      const user = data[key];
      const wire = desktops?.[key];
      if (wire) {
        step = "installed-" + key;
        const denied =
          key === "a"
            ? [data.second.project, data.b.book.project]
            : [data.a.book.project, data.second.project];
        wire.send(
          "begin",
          identifiers.parse({
            project: user.book.project,
            chapter: user.book.chapter,
            account: user.account,
            tenant: user.tenant,
            denied
          })
        );
        await wire.ack("installed");
      }
      const password = randomBytes(24).toString("hex");
      const stopApi = await service("api", {
        ...common,
        AUTHOR_SETUP_ADMIN: user.account + ":" + user.tenant
      });
      try {
        if (settings.pair) {
          step = "registrar";
          const until = performance.now() + 300000;
          let waiting = false;
          for (;;) {
            const socket = lstatSync("/run/nm-device-pairing.sock", { throwIfNoEntry: false });
            step = socket ? "registrar-permissions" : "registrar";
            if (registrarReady(socket, gid)) break;
            if (!waiting) {
              console.error("WAITING_FOR_LOCAL_REGISTRAR");
              console.error("On the Linux console: sudo ./maestro-writer pairing");
              waiting = true;
            }
            guard(performance.now() < until);
            await delay(500, undefined, { signal: stopped.signal });
          }
        }
        step = "firefox";
        stopped.signal.throwIfAborted();
        const browser = await launchOriginBrowser(true);
        const closeBrowser = closeOnAbort(stopped.signal, () => browser.close());
        try {
          stopped.signal.throwIfAborted();
          const context = await browser.newContext({ acceptDownloads: false });
          try {
            const page = await context.newPage();
            page.setDefaultTimeout(30000);
            step = "setup-" + key;
            const args = [page, site, user, { password, activation: settings.activation[key] }] as const;
            const progress = (name: string) => {
              step = name + "-" + key;
            };
            if (wire) {
              const input = await originCodes(...args, writer, progress);
              progress("windows");
              wire.send("codes", input);
              const proof = paired.parse(await wire.read("paired"));
              const id = proof.id;
              proofs.set(key, proof);
              progress("activation");
              await page.getByRole("status").filter({ hasText: "已连接到" }).waitFor();
              progress("owner");
              await confirmOwner(settings.systemUrl, data, key, id);
              ids.set(key, id);
              progress("enrollment");
              guard((await wire.read("enrolled")) === id);
            } else if (settings.pair) {
              await originCodes(...args, writer, progress);
              step = "cancel-" + key;
              const cancel = page.getByRole("button", { name: "取消配对", exact: true });
              const [cancelled] = await Promise.all([
                page.waitForResponse(
                  (r) =>
                    r.url() === args[1] + "/api/v1/cli-device-pairing" && r.request().method() === "DELETE"
                ),
                cancel.click()
              ]);
              progress("cancel-http-" + String(cancelled.status()));
              guard(cancelled.ok());
              await cancel.waitFor({ state: "hidden" });
              await page.getByRole("button", { name: "重新生成", exact: true }).waitFor();
            } else await originSetup(...args, progress);
            guard(new URL(page.url()).origin === site);
            console.error("AUTHOR_OK_" + key);
          } finally {
            await context.close();
          }
        } finally {
          await closeBrowser();
        }
      } finally {
        await stopApi();
      }
    }
    if (desktops) {
      stopBusiness = await service("api", common);
      const confirm = async () => {
        stopped.signal.throwIfAborted();
        step = "bindings";
        guard(registry().length === 2 && new Set(ids.values()).size === 2);
        for (const k of actors) await confirmOwner(settings.systemUrl, data, k, z.uuid().parse(ids.get(k)));
      };
      const connected = desktops;
      const progress = (label: string) => {
        stopped.signal.throwIfAborted();
        step = "creative-" + label;
      };
      await exerciseStages(
        workbench,
        {
          bindings: confirm,
          read: async (k, revoked) => {
            await business(
              connected[k],
              settings.appUrl,
              data,
              (s) => {
                step = s + "-" + k;
              },
              revoked
            );
            console.error("READ_ONLY_OK_" + k);
          },
          verifyRevocation: async (k) => verifyRevoked(settings.appUrl, data[k]),
          verifySamples: async () => {
            await observe(settings.appUrl, data);
          },
          productionDone: () => {
            console.error("E03 PRODUCTION REVOKED");
          },
          creative: async () => {
            guard(stopBusiness && workbench);
            await stopBusiness();
            stopBusiness = undefined;
            const target = await runEditor(
              {
                start: () => service("api", { ...runtime, ...apiPhase("creative", settings.pair) }),
                bindings: confirm,
                pause: (stop) =>
                  pauseRound(settings.appUrl, runtime.VALKEY_URL, run, data.b, connected.b, stop, progress),
                resume: (saved) => resumeRound(settings.appUrl, data.b, saved, connected.b, progress),
                restoreProduction: async () => {
                  const failedAt = step;
                  stopBusiness = await service("api", common);
                  step = failedAt;
                }
              },
              stopped.signal
            );
            await confirm();
            for (const k of actors) await verifyRevoked(settings.appUrl, data[k]);
            await observe(settings.appUrl, data, target);
            console.error("E04 MOCK VERIFIED");
          }
        },
        stopped.signal
      );
      stopped.signal.throwIfAborted();
      console.error("E03 BUSINESS OK");
    }
  } finally {
    const previous = step;
    if (settings.tls && previous !== "bindings") console.error("LAST_STEP_" + previous);
    try {
      if (desktops) {
        try {
          stopped.signal.throwIfAborted();
          for (const key of actors) {
            const wire = desktops[key];
            if (!wire.stopped) {
              wire.send("stop");
              await wire.ack("stopped");
              wire.close();
            }
          }
        } finally {
          desktops.close();
        }
      }
      if (settings.tls) {
        stopped.signal.throwIfAborted();
        if (batch) requireStopped(desktops);
        if (!stopBusiness && (batch || registry().length)) stopBusiness = await service("api", common);
        step = "remove";
        history = await awaitRemoval(
          stopped.signal,
          history,
          settings.systemUrl,
          data,
          ids,
          batch ? { run, proofs } : undefined
        );
      }
    } finally {
      await closeServices(stopBusiness, stopWeb, (failure) => {
        step = failure;
      });
    }
    stopped.signal.throwIfAborted();
    if (settings.pair) {
      step = "verify-removal-history";
      requireFreshInstance(history);
      if (settings.tls) {
        outcome.cleared = true;
        console.error("DEVICES_CLEARED");
      }
    }
    step = previous;
  }
}
try {
  await main();
} catch {
  console.error("ORIGIN_FAILED_" + step);
  process.exitCode = outcome.cleared ? 73 : 1;
} finally {
  // 失败时尚未读到末次回执。父进程在等归属证明，不能再反过来等父进程关闭输入。
  if (controlled) process.stdin.destroy();
  unwatch();
}
