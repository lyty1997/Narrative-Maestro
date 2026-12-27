/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在 Windows 普通测试账号的交互桌面安装并首配，独立通过 Edge 和 MCP 完成单书只读验收。
 */
import { spawnSync } from "node:child_process";
import { X509Certificate } from "node:crypto";
import { once } from "node:events";
import { writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { connect, createSecureContext } from "node:tls";
import { checkedBytes, directory, inspect, readRegistration } from "../native/files.ts";
import { offlineDiscovery } from "./client.ts";
import { desktopRoot, install, pair, verifyMachine } from "./desktop.ts";
import { codes, sample, type Actor } from "./fixture.ts";
import { guard, inventory, owner, type Check } from "./lab.ts";
import { identifiers, link, peer, pin, port, publicCert, trial } from "./live-link.ts";
import { enrollment, permission, exerciseWorkbench } from "./workbench.ts";
import { paired } from "./batch-policy.ts";
import { digest } from "../native/package.ts";

function ephemeral(actor: Actor) {
  const cmd = `$ErrorActionPreference='Stop'
$rsa=[System.Security.Cryptography.RSACng]::new(2048)
$req=[System.Security.Cryptography.X509Certificates.CertificateRequest]::new('CN=nm-test-client-${actor}',$rsa,[System.Security.Cryptography.HashAlgorithmName]::SHA256,[System.Security.Cryptography.RSASignaturePadding]::Pkcs1)
$now=[DateTimeOffset]::UtcNow
$c=$req.CreateSelfSigned($now.AddMinutes(-1),$now.AddHours(1))
[Console]::WriteLine([Convert]::ToBase64String($c.RawData))
[Console]::WriteLine([Convert]::ToBase64String($c.Export([System.Security.Cryptography.X509Certificates.X509ContentType]::Pfx,'')))
$c.Dispose()
$rsa.Dispose()`;
  const result = spawnSync(
    "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", cmd],
    { timeout: 20000, windowsHide: true, encoding: "utf8" }
  );
  guard(result.status === 0);
  const [pub, pfx, ...rest] = result.stdout.trim().split(/\r?\n/u);
  guard(pub && pfx && !rest.length);
  const cert = publicCert.parse(new X509Certificate(Buffer.from(pub, "base64")).toString().trim());
  const bundle = Buffer.from(pfx, "base64");
  createSecureContext({ pfx: bundle, passphrase: "" });
  return { cert, bundle };
}

let report: (stage: string) => void = () => undefined;
let stage = "machine";
async function main() {
  const run = trial.parse(process.argv[2]);
  const user = process.argv[3] ?? "";
  const dir = directory(desktopRoot(run, user, userInfo().username));
  const root = dirname(dir);
  const slot = inventory.parse(JSON.parse(checkedBytes(join(root, "slot.json")).toString("utf8")));
  guard(slot.slot === run && slot.windows.user === "nm-lab-a" && slot.windowsB.user === "nm-lab-b");
  const key = user === "nm-lab-a" ? "a" : "b";
  const lab = key === "a" ? slot : { ...slot, windows: slot.windowsB, windowsB: slot.windows };
  verifyMachine(lab.windows.instance);
  const build = owner.shape.build.parse(process.argv[4] ?? "windows");
  const round = owner.shape.round.parse(Number(process.argv[5] ?? "1"));
  const offline = process.argv.length === 7 && process.argv[6] === "--offline";
  const creative = process.argv.length === 7 && process.argv[6] === "--workbench";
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
  report = (s) => {
    guard(/^[a-z0-9-]{1,48}$/u.test(s));
    stage = s;
    writeFileSync(file, JSON.stringify({ run, key, stage, build, round }), { flush: true });
  };
  const check: Check = async (name, action) => {
    report(name);
    await action();
  };
  report("install");
  const entry = await install(lab, lease, report);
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
  const { cert, bundle } = ephemeral(key);
  writeFileSync(join(dir, "client.pem"), cert, { flag: "wx", flush: true });
  report("waiting");
  const path = join(root, "server.pem");
  const until = Date.now() + 25 * 60_000;
  while (!inspect(path)) {
    guard(Date.now() < until);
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
    minVersion: "TLSv1.3",
    maxVersion: "TLSv1.3",
    rejectUnauthorized: true
  });
  try {
    await once(socket, "secureConnect", { signal: AbortSignal.timeout(15000) });
    guard(peer(socket, lab.writer) === pin(server));
    const wire = link(socket, run, key);
    report("ready");
    wire.send("ready");
    try {
      const { tenant, account, project, chapter, denied } = identifiers.parse(await wire.read("begin"));
      const workspace = "nm-" + key + "-" + run;
      const author = {
        tenant,
        account,
        workspace,
        email: workspace + "@example.invalid",
        book: { ...sample(run, key), project, chapter }
      };
      report("codes");
      wire.send("installed");
      const input = codes.parse(await wire.read("codes"));
      report("pair");
      const device = await pair(lab, lease, entry, input.pairing, key === "b", report);
      const request = digest(checkedBytes(join(dir, "client", "devices", device.device, "request.json")));
      wire.send(
        "paired",
        paired.parse({ id: device.device, request, pack: { build, round, sha256: lease.sha256 } })
      );
      const password = await enrollment(check, device, author, input, report);
      report("enrolled");
      wire.send("enrolled", device.device);
      await wire.ack("verify");
      await permission(
        check,
        device,
        author,
        password,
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
        report
      );
      report("verified");
      if (creative) await exerciseWorkbench(device, author, password, key === "b", report);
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
