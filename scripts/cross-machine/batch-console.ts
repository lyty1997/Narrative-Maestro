/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：仅在专用 Linux 来宾本机启动的测试批次。普通账号跑网页，回收只取本机新登记。
 */
import { getAsset, isSea } from "node:sea";
import { createServer, type Socket } from "node:net";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { networkInterfaces } from "node:os";
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  chmodSync,
  chownSync,
  unlinkSync,
  rmdirSync
} from "node:fs";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { createInterface } from "node:readline/promises";
import { peerUid } from "../../apps/api/src/cli/peer.ts";
import { enrollment } from "../../packages/core/src/services/cli-device.ts";
import { guard } from "./lab.ts";
import { batchSocket, Limits, pins, start, verifyCompleted, type Job } from "./batch-policy.ts";
import { terminal, serviceUser, owner } from "../remote/system.ts";
import { installation, deviceStatus } from "../remote/installation.ts";
import { exclusive } from "../remote/prepare.ts";
import { clear } from "../remote/remove.ts";
import { digest } from "../native/package.ts";
import { fileHash } from "../native/files.ts";
import { receive } from "./origin-control.ts";
import { referenceHash } from "./removal-history.ts";

const directory = dirname(batchSocket);
const worker = join(directory, "worker.mjs");
const home = "/home/nm-lab-writer";
const release = home + "/nm348-e02-ff2";
const node = release + "/node-v26.15.1-linux-x64/bin/node";
const now = () => Number(readFileSync("/proc/uptime", "ascii").split(" ")[0]) * 1000;
const shutdown = new AbortController();
const config = () => pins.parse(JSON.parse(getAsset("pins", "utf8")));
type Config = ReturnType<typeof config>;
function check(p: Config) {
  guard(readFileSync("/etc/machine-id", "utf8").trim() === p.slot.linux.instance.replaceAll("-", ""));
  guard(
    Object.values(networkInterfaces()).some((rows) =>
      rows?.some((row) => !row.internal && row.address === p.slot.writer)
    )
  );
  const site = installation(p.gate);
  guard(site.service.uid === 1001 && site.service.gid === 1001 && site.service.name === p.slot.linux.user);
  guard(site.service.dir === home && site.service.shell === "/usr/sbin/nologin");
  guard(digest(site.listener.hostKey) === p.slot.hostKey && fileHash(node) === p.node);
  return site;
}
function empty(p: Config) {
  const site = check(p);
  guard(site.registry.devices.length === 0);
  return site.registry;
}
async function retire(
  p: Config,
  job: Job,
  before: ReturnType<typeof empty>,
  proof: unknown,
  signal: AbortSignal,
  limits: Limits
) {
  await exclusive(async () => {
    let site = check(p);
    const active = site.registry.devices;
    guard(isDeepStrictEqual({ ...site.registry, devices: [] }, before));
    const linked = active.map((d) => {
      const e = enrollment(d);
      guard(
        e?.answer.data.host === p.slot.writer &&
          e.answer.data.host_key === site.listener.hostKey &&
          e.answer.data.port === site.listener.port
      );
      return { id: d.deviceId, request: e.request.sha256 };
    });
    verifyCompleted(job, proof, linked);
    const status = await deviceStatus(site);
    guard(status && !status.disabled.length && !status.pending.length);
    for (const device of active) {
      signal.throwIfAborted();
      guard(limits.remaining(now()) > 0);
      // 从本机清单选定，外来编号只能用于核对，不能指定移除目标。
      await clear(site, device.deviceId, p.gate, signal);
      const fresh = check(p);
      const retained = site.registry.devices.filter((d) => d.deviceId !== device.deviceId);
      guard(isDeepStrictEqual(fresh.registry.devices, retained));
      const prior = site.registry.removed ?? [];
      const removed = fresh.registry.removed ?? [];
      guard(removed.length === prior.length + 1 && isDeepStrictEqual(removed.slice(0, -1), prior));
      const last = removed.at(-1);
      guard(
        last?.deviceId === device.deviceId &&
          last.fingerprint === device.fingerprint &&
          last.request?.sha256 === enrollment(device)?.request.sha256
      );
      site = fresh;
    }
    const final = await deviceStatus(site);
    guard(final && !final.disabled.length && !final.pending.length && !site.registry.devices.length);
  });
  return empty(p);
}
async function run(
  socket: Socket,
  p: Config,
  limits: Limits,
  signal: AbortSignal,
  baseline: ReturnType<typeof empty>
) {
  socket.setTimeout(30000, () => socket.destroy());
  const connected = () => !socket.destroyed;
  guard((await peerUid(socket)) === 1000 && connected());
  const read = (n: number) => receive(socket.iterator({ destroyOnReturn: false }), n);
  const job = start.parse(JSON.parse(await read(2048)));
  guard(job.pack.sha256 === p.slot.packages[job.pack.build]);
  guard(isDeepStrictEqual(empty(p), baseline) && fileHash(worker) === p.worker);
  limits.take(job.run, now());
  socket.write("GO\n");
  const input = await read(2 * 1024 * 1024);
  socket.setTimeout(0);
  signal.throwIfAborted();
  guard(connected());
  const child = spawn(
    "/usr/bin/setpriv",
    ["--reuid=1001", "--regid=1001", "--clear-groups", "--no-new-privs", node, worker, "--batch"],
    {
      cwd: "/",
      stdio: "pipe",
      env: {
        NODE_ENV: "test",
        HOME: home,
        PATH: "/usr/bin:/bin",
        LANG: "C.UTF-8",
        PLAYWRIGHT_BROWSERS_PATH: release + "/pw",
        XDG_DATA_HOME: release + "/share",
        NM_BATCH_RUN: job.run,
        NM_BATCH_CLIENT: p.client,
        NM_BATCH_WRITER: p.slot.writer
      }
    }
  );
  const closed = new Promise<number | null>((resolve) => child.once("close", resolve));
  const stop = () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
  };
  child.once("error", stop);
  child.stdin.on("error", stop);
  child.stderr.on("error", stop);
  child.stderr.on("data", (b: Buffer) => {
    if (b.length > 1024) return;
    for (const line of b.toString("utf8").split("\n")) {
      if (
        /^(?:WAITING_FOR_WINDOWS|WINDOWS_READY|AUTHOR_OK_[ab]|READ_ONLY_OK_[ab]|E03 BUSINESS OK|E03 PRODUCTION REVOKED|E04 MOCK VERIFIED|DEVICES_CLEARED|(?:LAST_STEP|ORIGIN_FAILED)_[a-z0-9-]{1,48})$/u.test(
          line
        )
      )
        console.log(line);
    }
  });
  signal.addEventListener("abort", stop, { once: true });
  const disconnected = new AbortController();
  const disconnect = () => {
    disconnected.abort();
    stop();
  };
  socket.once("close", disconnect);
  const line = (n: number) => receive(child.stdout.iterator({ destroyOnReturn: false }), n);
  try {
    child.stdin.write(input + "\n");
    const proof: unknown = JSON.parse(await line(4096));
    signal.throwIfAborted();
    guard(connected() && limits.remaining(now()) > 0);
    const after = await retire(
      p,
      job,
      baseline,
      proof,
      AbortSignal.any([signal, disconnected.signal]),
      limits
    );
    child.stdin.write("REMOVED\n");
    const hash = await line(65);
    guard(hash === referenceHash(after.removed ?? []));
    child.stdin.end(hash + "\n");
    const status = await closed;
    guard((status === 0 || status === 73) && isDeepStrictEqual(empty(p), after));
    socket.end(String(status) + " " + hash + "\n");
    console.log(
      status === 0
        ? "[OK] Business and registry verified."
        : "[FAILED] Business check failed. Device removal verified."
    );
    return after;
  } finally {
    signal.removeEventListener("abort", stop);
    socket.off("close", disconnect);
    child.stdin.destroy();
    stop();
    await closed;
  }
}

async function batch() {
  terminal();
  guard(isSea() && process.getuid?.() === 0 && process.geteuid?.() === 0 && process.argv.length === 2);
  process.umask(0o077);
  const p = config();
  const preparer = serviceUser("lyty");
  guard(preparer.uid === 1000 && p.slot.linux.user === "nm-lab-writer");
  guard(p.slot.writer === "192.168.0.164" && p.client === "192.168.0.168");
  guard(
    p.slot.windows.instance === "35d23f71-14f3-4621-a6ff-ec6451273084" &&
      p.slot.windowsB.instance === p.slot.windows.instance
  );
  guard(p.slot.windows.user === "nm-lab-a" && p.slot.windowsB.user === "nm-lab-b");
  owner("/run", true);
  owner("/usr/bin/setpriv", false);
  let baseline = empty(p);
  const bytes = Buffer.from(getAsset("worker"));
  guard(digest(bytes) === p.worker);
  console.log("NM348 TEST ONLY: 192.168.0.164 + 192.168.0.168. Max 8 runs / 8 hours.");
  console.log("Auto-remove only new verified test devices. Ctrl+C to stop.");
  console.log("Windows", p.slot.packages.windows, "\nCross", p.slot.packages.linux, "\nWorker", p.worker);
  const reader = createInterface({ input: process.stdin, output: process.stdout });
  try {
    guard((await reader.question("Type BATCH to start: ")) === "BATCH");
  } finally {
    reader.close();
  }
  const limits = new Limits(now());
  const signal = shutdown.signal;
  let busy: Promise<void> | undefined;
  const server = createServer((socket) => {
    socket.on("error", () => socket.destroy());
    if (signal.aborted || busy || limits.full()) {
      socket.destroy();
      return;
    }
    const close = () => {
      socket.destroy();
    };
    signal.addEventListener("abort", close, { once: true });
    busy = run(socket, p, limits, signal, baseline)
      .then((next) => {
        baseline = next;
      })
      .catch(() => {
        socket.destroy();
        console.error("[HOLD] Batch stopped. Preserve the current database.");
        process.exitCode = 1;
        shutdown.abort();
      })
      .finally(() => {
        signal.removeEventListener("abort", close);
        busy = undefined;
        if (limits.full()) shutdown.abort();
      });
  });
  mkdirSync(directory, { mode: 0o700 });
  writeFileSync(worker, bytes, { flag: "wx", mode: 0o600, flush: true });
  chmodSync(worker, 0o444);
  try {
    server.listen(batchSocket);
    await once(server, "listening");
    chownSync(batchSocket, preparer.uid, preparer.gid);
    chmodSync(batchSocket, 0o600);
    chmodSync(directory, 0o711);
    guard(lstatSync(batchSocket).isSocket());
    const clock = setInterval(() => {
      if (limits.remaining(now()) <= 0) shutdown.abort();
    }, 1000);
    try {
      console.log("BATCH READY");
      if (!signal.aborted) await once(signal, "abort");
    } finally {
      clearInterval(clock);
    }
  } finally {
    if (server.listening) server.close();
    await busy;
    if (fileHash(worker) === p.worker) unlinkSync(worker);
    rmdirSync(directory);
  }
}
for (const s of ["SIGHUP", "SIGINT", "SIGTERM"] as const)
  process.once(s, () => {
    shutdown.abort();
  });
try {
  await batch();
} catch {
  console.error("BATCH BLOCKED: verify local console, instance, installation and registry.");
  process.exitCode = 1;
}
