/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在 Windows 普通测试账号的交互桌面安装并首配，独立通过 Edge 和 MCP 完成单书只读验收。
 */
import { clientIdentity } from "./client-identity.ts";
import { once } from "node:events";
import { writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { connect } from "node:tls";
import { checkedBytes, directory, inspect, readRegistration } from "../native/files.ts";
import { offlineDiscovery } from "./client.ts";
import { desktopRoot, install, pair, verifyMachine } from "./desktop.ts";
import { codes } from "./fixture.ts";
import { guard, owner, type Check } from "./lab.ts";
import { desktopSlot } from "./dedicated.ts";
import { beginDesktop, link, peer, pin, port, publicCert, tlsPolicy, trial } from "./live-link.ts";
import { enrollment, permission, exerciseWorkbench } from "./workbench.ts";
import { paired } from "./batch-policy.ts";
import { digest } from "../native/package.ts";

let report: (stage: string) => void = () => undefined;
let stage = "machine";
async function main() {
  const run = trial.parse(process.argv[2]);
  const user = process.argv[3] ?? "";
  const dir = directory(desktopRoot(run, user, userInfo().username));
  const root = dirname(dir);
  const lab = desktopSlot(checkedBytes(join(root, "slot.json")), run, user);
  const key = user === "nm-lab-a" ? "a" : "b";
  verifyMachine(lab.windows.instance);
  const build = owner.shape.build.parse(process.argv[4] ?? "windows");
  const round = owner.shape.round.parse(Number(process.argv[5] ?? "1"));
  const offline = process.argv.length === 7 && process.argv[6] === "--offline";
  const managed = process.argv.length === 7 && process.argv[6] === "--managed-workbench";
  const creative = managed || (process.argv.length === 7 && process.argv[6] === "--workbench");
  guard(process.argv.length === 4 || process.argv.length === 6 || offline || creative);
  const lease = owner.parse({
    slot: run,
    run,
    version: lab.version,
    round,
    build,
    sha256: lab.packages[build]
  });
  const file = join(dir, "progress.json");
  guard(!inspect(file));
  let bound: string | undefined;
  report = (s) => {
    guard(/^[a-z0-9-]{1,48}$/u.test(s));
    stage = s;
    writeFileSync(file, JSON.stringify({ run, key, stage, build, round, bound }), { flush: true });
  };
  const check: Check = async (name, action) => {
    report(name);
    await action();
  };
  report("install");
  const entry = await install(lab, lease, report, managed);
  if (offline) {
    const row = readRegistration(join(dir, "client"));
    guard(row?.entry.entry_id === entry && row.entry.target === null);
    for (const n of [1, 2]) {
      report("offline-" + String(n));
      await offlineDiscovery(row.path);
    }
    report("offline-done");
    return;
  }
  report("identity");
  const writerTime = checkedBytes(join(root, "verifier-ms")).toString("utf8");
  const { cert, bundle } = clientIdentity(key, writerTime);
  writeFileSync(join(dir, "client.pem"), cert, { flag: "wx", flush: true });
  report("waiting");
  const path = join(root, "server.pem");
  const until = performance.now() + 25 * 60_000;
  while (!inspect(path)) {
    guard(performance.now() < until);
    await delay(500);
  }
  const server = publicCert.parse(checkedBytes(path).toString("utf8").trim());
  report("connect");
  const socket = connect({
    host: lab.writer,
    port,
    pfx: bundle,
    passphrase: "",
    ca: server,
    ...tlsPolicy
  });
  try {
    await once(socket, "secureConnect", { signal: AbortSignal.timeout(15000) });
    guard(peer(socket, lab.writer) === pin(server));
    const wire = link(socket, run, key);
    report("ready");
    wire.send("ready");
    try {
      const { author, denied } = beginDesktop(run, key, await wire.read("begin"));
      report("codes");
      wire.send("installed");
      const input = codes.parse(await wire.read("codes"));
      report("pair");
      const pending = pair(lab, lease, entry, input.pairing, key === "b", report, managed, wire.signal);
      input.pairing = "";
      const device = await pending;
      if (managed) bound = digest(run + ":" + device.device);
      const request = digest(checkedBytes(join(dir, "client", "devices", device.device, "request.json")));
      wire.send(
        "paired",
        paired.parse({ id: device.device, request, pack: { build, round, sha256: lease.sha256 } })
      );
      const reopen = await enrollment(check, device, author, input, report, wire.signal);
      report("enrolled");
      wire.send("enrolled", device.device);
      guard((await wire.read("verify")) === (creative ? "workbench" : true));
      await permission(
        check,
        device,
        author,
        reopen,
        denied,
        async (action) => {
          wire.send("before");
          await wire.ack("checked");
          try {
            await action();
          } finally {
            wire.send("after");
            await wire.ack("stable");
          }
        },
        report,
        wire.signal
      );
      report("verified");
      if (creative) await exerciseWorkbench(device, author, reopen, key === "b", report, wire);
      wire.send("done");
    } catch (error) {
      if (!wire.stopRequested) {
        wire.send("failed");
        await wire.ack("stop");
      }
      wire.send("stopped");
      wire.close();
      await once(socket, "close", { signal: AbortSignal.timeout(10000) });
      throw error;
    }
    await wire.ack("stop");
    wire.send("stopped");
    wire.close();
    await once(socket, "close", { signal: AbortSignal.timeout(10000) });
    report(creative ? (key === "b" ? "restored" : "revoked") : "done");
  } finally {
    socket.destroy();
  }
}
try {
  await main();
} catch {
  process.exitCode = 1;
  report("failed-" + stage);
}
