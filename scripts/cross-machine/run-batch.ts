/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：由开发控制端编排一轮专用来宾的桌面、公开证书、原站和两端回收。
 */
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { setTimeout as pause } from "node:timers/promises";
import { z } from "zod";
import { guard, inventory, owner, verifierTime, verifyClocks } from "./lab.ts";
import { certificateDelay, publicCert, trial } from "./live-link.ts";
import { originFailure, watchInstallation, watchOrigin } from "./origin-result.ts";
import { digest } from "../native/package.ts";

const manifest = z.strictObject({
  slot: inventory,
  runner: z.string().regex(/^runner[0-9]{1,3}$/u),
  release: z.string().regex(/^e03[a-z0-9]+$/u),
  previous: z.strictObject({ run: trial, deviceHash: z.hash("sha256") }).optional(),
  script: z.hash("sha256"),
  check: z.hash("sha256")
});
const report = z.strictObject({
  name: z.enum(["nm-lab-a", "nm-lab-b"]),
  stage: z.string().regex(/^[a-z0-9-]{1,48}$/u),
  cert: z.union([z.literal(""), publicCert])
});
type Host = "win168" | "linux164";
const sshRoot = join(homedir(), ".ssh");
const clients = {
  win168: {
    account: "lyzim",
    address: "192.168.0.168",
    fingerprint: "L8h9xJ7T5W9Dj1vqFHwdLIQytEJaPS/9a2RDHOB0ZxE"
  },
  linux164: {
    account: "lyty",
    address: "192.168.0.164",
    fingerprint: "hTXBTcWN3iuJKsL4+0ymZOkDSOh8UYYeqvzYwmglS9M"
  }
};
function connection(host: Host) {
  const spec = clients[host];
  const prefix = join(sshRoot, "nm348_" + host);
  const file = prefix + "_known_hosts";
  const pin = readFileSync(file, "utf8").trim().split(/\s+/u);
  guard(pin.length === 3 && pin[0] === spec.address && pin[1] === "ssh-ed25519" && pin[2]);
  guard(
    Buffer.from(digest(Buffer.from(pin[2], "base64")), "hex")
      .toString("base64")
      .replace(/=+$/u, "") === spec.fingerprint
  );
  return [
    "-T",
    "-F",
    "none",
    "-o",
    "StrictHostKeyChecking=yes",
    "-o",
    "UserKnownHostsFile=" + file.replaceAll("\\", "/"),
    "-o",
    "GlobalKnownHostsFile=none",
    "-o",
    "HostKeyAlgorithms=ssh-ed25519",
    "-o",
    "BatchMode=yes",
    "-o",
    "IdentitiesOnly=yes",
    "-o",
    "IdentityAgent=none",
    "-o",
    "ClearAllForwardings=yes",
    "-o",
    "ForwardAgent=no",
    "-o",
    "ConnectTimeout=10",
    "-i",
    prefix + "_ed25519",
    spec.account + "@" + spec.address
  ];
}
function call(host: Host, command: string, input?: string) {
  const result = spawnSync("ssh.exe", [...connection(host), command], {
    input,
    encoding: "utf8",
    windowsHide: true,
    timeout: 210000,
    maxBuffer: 16384
  });
  guard(result.status === 0 && !result.stderr.trim());
  return result.stdout.trim().split(/\r?\n/u);
}
const linuxBase =
  [
    "set -eu",
    "umask 077",
    'test "$(id -un)" = lyty',
    'test "$(systemd-id128 machine-id --uuid)" = f08d2de2-0bfe-45ec-8f01-81e3c3a257f1',
    'cd "$HOME/nm348-lab"',
    'test "$(pwd -P)" = "$HOME/nm348-lab"',
    'test "$(stat -c %a .)" = 700'
  ].join("\n") + "\n";
const linux = (cmd: string) => call("linux164", linuxBase + cmd).join("\n");
function sampleClock(host: Host) {
  const sent = Math.floor(performance.now());
  const raw =
    host === "linux164"
      ? linux("./node-v26.15.1-linux-x64/bin/node -p 'Date.now()'")
      : call(
          host,
          'powershell.exe -NoProfile -NonInteractive -Command "[DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()"'
        ).join("\n");
  const received = Math.floor(performance.now());
  return { sent, remote: verifierTime(raw), received };
}
async function checkCertificate(cert: string, sample: number, verifier: Host) {
  const delay = certificateDelay(cert, sample, sampleClock(verifier).remote);
  if (delay) {
    await pause(delay);
    guard(certificateDelay(cert, sample, sampleClock(verifier).remote) === 0);
  }
}
let step = "input";
const installation = watchInstallation();
async function main() {
  guard(process.platform === "win32" && process.argv.length === 6);
  const mode = z.enum(["check", "run", "workbench", "collect-old", "offline"]).parse(process.argv[2]);
  const creative = mode === "workbench";
  const offline = mode === "offline";
  const m = manifest.parse(JSON.parse(readFileSync(z.string().parse(process.argv[3]), "utf8")));
  const build = owner.shape.build.parse(process.argv[4]);
  const round = owner.shape.round.parse(Number(process.argv[5]));
  const legacy = mode === "collect-old";
  guard(!legacy || (build === "windows" && round === 1));
  const run = trial.parse(legacy ? m.previous?.run : randomBytes(12).toString("hex"));
  const slot = { ...m.slot, slot: run };
  const runner = m.runner;
  const app = readFileSync(join(import.meta.dirname, "batch-desktop.ps1"), "utf8")
    .split(/\r?\n/u)
    .filter((line) => line.trim() && !line.trimStart().startsWith("#"))
    .join("\n");
  guard(
    slot.writer === clients.linux164.address && slot.linux.instance === "f08d2de2-0bfe-45ec-8f01-81e3c3a257f1"
  );
  guard(
    slot.windows.instance === "35d23f71-14f3-4621-a6ff-ec6451273084" &&
      slot.windowsB.instance === slot.windows.instance
  );
  const desktop = installation.bind((op, extra = {}) => {
    const cfg = Buffer.from(
      JSON.stringify({ slot, runner, op, legacy, offline, creative, build, round, ...extra })
    ).toString("base64");
    const lines = call(
      "win168",
      "powershell.exe -NoLogo -NoProfile -NonInteractive -Command -",
      "& {\n$ErrorActionPreference='Stop'\n$encoded='" + cfg + "'\n& {\n" + app + "\n}\n'OK'\n}\n\n\n"
    );
    guard(lines.pop() === "OK");
    return lines;
  });
  const progress = () => {
    const result = desktop("status").map((v) => report.parse(JSON.parse(v)));
    guard(result.length === 2 && result[0]?.name === "nm-lab-a" && result[1]?.name === "nm-lab-b");
    return result;
  };
  const script = "data-lab-" + m.release + ".sh";
  const check = "data-check-" + m.release + ".mjs";
  const preflight =
    "echo '" +
    m.script +
    "  " +
    script +
    "' | sha256sum -c --status -\necho '" +
    m.check +
    "  " +
    check +
    "' | sha256sum -c --status -\n";
  console.log("E03", mode, build, round, run);
  step = "164-files";
  const state = offline
    ? "OFFLINE"
    : linux(
        preflight +
          "if test -e data-run.json; then echo PENDING; elif test -S /run/nm348-batch/control.sock; then echo READY; else echo CLOSED; fi"
      );
  if (!offline) {
    guard(["PENDING", "READY", "CLOSED"].includes(state));
    const registrar = linux(
      "if test -S /run/nm-device-pairing.sock && grep -qF ' /run/nm-device-pairing.sock' /proc/net/unix; then echo READY; else echo ABSENT; fi"
    );
    guard(registrar === "READY" || registrar === "ABSENT");
    console.log("164", state, "REGISTRAR", registrar);
    if (mode === "run" || creative) {
      step = "164-batch";
      guard(state === "READY");
      step = "164-registrar";
      guard(registrar === "READY");
    }
  }
  step = "168-desktops";
  if (!legacy) desktop("check");
  let writerClock: number | undefined;
  if (!offline && !legacy) {
    step = "clock";
    const writer = sampleClock("linux164"),
      client = sampleClock("win168");
    verifyClocks(writer, client);
    writerClock = writer.remote;
    console.log("CLOCK SAMPLE 168 minus 164 (approx ms, informational only)", client.remote - writer.remote);
  }
  if (mode === "check") {
    console.log("168 DESKTOPS OK");
    return;
  }
  step = "164-previous-run";
  if (legacy) guard(state === "READY" || state === "CLOSED");
  let passed = false;
  let failedStep: string | undefined;
  if (!legacy) {
    step = "install";
    desktop("start", { writerClock: writerClock?.toString() });
    const until = performance.now() + 180000;
    let rows = progress();
    while (rows.some((v) => v.stage !== (offline ? "offline-done" : "waiting"))) {
      if (
        rows.some((v) => v.stage.startsWith("failed-")) &&
        rows.every((v) => v.stage.startsWith("failed-") || v.stage === (offline ? "offline-done" : "waiting"))
      ) {
        console.error("168", ...rows.map((r) => r.stage));
        throw new Error("installation failed");
      }
      guard(performance.now() < until);
      await pause(3000);
      rows = progress();
    }
    console.log("168 INSTALLED");
    if (offline) {
      step = "offline-cleanup";
      const terminal = desktop("collect", { retired: { run, build, round, devices: [] } });
      guard(terminal.filter((v) => /^nm-lab-[ab] (?:live|clean) 0$/u.test(v)).length === 4);
      installation.collected();
      console.log("168 OFFLINE MCP + UNINSTALL OK");
      return;
    }
    step = "certificates";
    const exchange = "e03-" + run;
    const certs = rows.map((r) => publicCert.parse(r.cert));
    guard(certs[0] !== certs[1]);
    const put = certs.map(
      (value, i) =>
        "printf %s '" + Buffer.from(value).toString("base64") + "' | base64 -d > " + (i ? "b" : "a") + ".pem"
    );
    step = "164-client-cert-validity";
    guard(writerClock !== undefined);
    for (const cert of certs) await checkCertificate(cert, writerClock, "linux164");
    const clientClock = sampleClock("win168").remote;
    put.push("printf %s " + String(clientClock) + " > verifier-ms");
    step = "certificates";
    const snapshot =
      "./node-v26.15.1-linux-x64/bin/node --input-type=module <<'JS'\n" +
      "import {readFileSync,writeFileSync,existsSync} from 'node:fs';import {createHash} from 'node:crypto';\n" +
      "const ids=existsSync('disabled-devices.json')?JSON.parse(readFileSync('disabled-devices.json','utf8')).rows.map(r=>createHash('sha256').update('" +
      run +
      ":'+r.deviceId).digest('hex')):[];\n" +
      "writeFileSync('" +
      exchange +
      "/before.json',JSON.stringify(ids),{mode:0o600,flag:'wx'});\nJS\n";
    guard(
      linux(
        "set -C\ntest ! -e data-run.json\ntest ! -L disabled-devices.json\ntest -S /run/nm348-batch/control.sock\nmkdir " +
          exchange +
          "\n" +
          snapshot +
          "cd " +
          exchange +
          "\n" +
          put.join("\n") +
          "\necho OK"
      ) === "OK"
    );
    const cmd =
      linuxBase +
      preflight +
      "test ! -e data-run.json\ntest -S /run/nm348-batch/control.sock\n" +
      "export NM_E03_RUN=" +
      run +
      " NM_E03_CLIENT=192.168.0.168 NM_E03_BATCH='" +
      JSON.stringify({ build, round, sha256: slot.packages[build], workbench: creative }) +
      "'\n" +
      "exec bash " +
      script +
      " " +
      slot.linux.instance +
      " " +
      slot.writer +
      " " +
      slot.hostKey +
      " " +
      m.check +
      " e03";
    step = "linux";
    const proc = spawn("ssh.exe", [...connection("linux164"), cmd], { windowsHide: true, stdio: "pipe" });
    let out = "";
    const origin = watchOrigin(proc);
    proc.stdin.end();
    const read = (chunk: Buffer) => {
      if (out.length < 32768) out += chunk.toString("utf8");
    };
    proc.stdout.on("data", read);
    proc.stderr.on("data", read);
    let delivered = false;
    try {
      const deadline = performance.now() + 240000;
      while (!origin.failed() && proc.exitCode === null && proc.signalCode === null) {
        guard(performance.now() < deadline);
        const value = linux(
          "if test -f " +
            exchange +
            "/server.pem && grep -q " +
            run +
            " data-run.json && ss -H -ltn 'sport = :43628' | grep -qF '192.168.0.164:43628'; then head -c 4097 " +
            exchange +
            "/server.pem; else echo WAIT; fi"
        );
        if (value !== "WAIT") {
          const cert = publicCert.parse(value);
          step = "168-server-cert-validity";
          await checkCertificate(cert, clientClock, "win168");
          guard(performance.now() < deadline);
          step = "deliver-server-cert";
          desktop("deliver", { cert });
          delivered = true;
          step = "164-result";
          console.log("164 + 168 CONNECTING");
          break;
        }
        await pause(2000);
      }
    } finally {
      // 管理连接异常时也等待本轮运行自身停止，不把丢失响应当作回收成功。
      const code = await origin.finish();
      if (code === undefined) {
        console.error("164 SSH TIMEOUT - HOLD, verify remote cleanup");
        throw new Error("missing SSH close");
      }
      const clean = out.includes(JSON.stringify({ run, cleanup: "passed", remaining: "0/0/0" }));
      passed =
        code === 0 &&
        clean &&
        delivered &&
        out.includes(
          JSON.stringify({ run, services: 3, volumes: 4, migrations: 59, roles: 2, scope: "e03" })
        );
      console.log("164", passed ? "BUSINESS OK" : "BUSINESS FAILED", clean ? "CLEAN" : "HOLD");
      if (!passed) {
        const failed = originFailure(out, delivered, step);
        failedStep = failed.step;
        step = failedStep;
        if (failed.phase) console.error("164", failed.phase, failed.reason ?? "");
        if (!clean) console.error("168", ...progress().map((r) => r.stage));
      }
      guard(delivered && clean && /\bDISABLED_VERIFIED \d+\b/u.test(out));
    }
  }
  step = "history";
  const rows = progress();
  console.log("168", ...rows.map((r) => r.stage));
  // 在 164 本机核对完整性，只取本轮新设备的不可跨轮比较摘要。历史台账不离开准备账号。
  const proof = linux(
    'test ! -e data-run.json\ntest ! -L disabled-devices.json\ntest "$(stat -c \'%u:%a:%h\' disabled-devices.json)" = "$(id -u):600:1"\n' +
      "./node-v26.15.1-linux-x64/bin/node --input-type=module <<'JS'\n" +
      "import {readFileSync} from 'node:fs';import {createHash} from 'node:crypto';\n" +
      "const hash=s=>createHash('sha256').update(s).digest('hex');const raw=readFileSync('disabled-devices.json','utf8');const {sha256,...b}=JSON.parse(raw);\n" +
      "if(b.run!=='" +
      run +
      "'||b.machine!=='" +
      slot.linux.instance +
      "'||hash(JSON.stringify(b))!==sha256)process.exit(1);\n" +
      "const old=new Set(" +
      (legacy ? "[]" : "JSON.parse(readFileSync('e03-" + run + "/before.json','utf8'))") +
      ");\n" +
      "const added=b.rows.map(r=>hash(b.run+':'+r.deviceId)).filter(id=>!old.delete(id));\n" +
      "if(old.size||added.length>2)process.exit(1);console.log(JSON.stringify(added));\nJS"
  );
  const devices = z.array(z.hash("sha256")).max(2).parse(JSON.parse(proof));
  console.log("164 RETIRED", devices.length);
  if (passed) guard(devices.length === 2);
  if (legacy) guard(devices.length === 1 && devices[0] === m.previous?.deviceHash);
  step = "collect";
  const terminal = desktop("collect", { retired: { run, build, round, devices } });
  guard(terminal.filter((v) => /^nm-lab-[ab] clean 0$/u.test(v)).length === 2);
  installation.collected();
  console.log("168 CLEAN");
  if (!legacy) {
    step = failedStep ?? "business";
    guard(
      passed &&
        (creative
          ? rows[0]?.stage === "revoked" && rows[1]?.stage === "restored"
          : rows.every((r) => r.stage === "done")) &&
        terminal.filter((v) => /^nm-lab-[ab] live 0$/u.test(v)).length === 2
    );
    console.log(creative ? "E03 PRODUCTION READ ONLY AND REVOKE OK" : "E03 READ ONLY OK");
    if (creative) console.log("E04 TEST API MOCK WORKBENCH RESTORE OK");
  }
}
try {
  await main();
} catch {
  const cleanup = installation.cancel();
  if (cleanup) console.log("168", cleanup);
  console.error("E03 STOP", step);
  process.exitCode = 1;
}
