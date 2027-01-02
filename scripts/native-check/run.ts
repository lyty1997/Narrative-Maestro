/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：用两个新原生包实跑独立用户环境的安装、诊断、配对、回退、升级和移除。
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync
} from "node:fs";
import { machine, release, tmpdir, version } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileHash, readRegistration } from "../native/files.ts";
import {
  client,
  encode,
  notice,
  receipt,
  setup,
  installPath,
  manifest,
  windowsStore,
  windowsReminder,
  windowsUse,
  releaseFiles
} from "../native/package.ts";
import { versionInUse } from "../native/version-use.ts";
import { runChild, system, win, type Shell } from "./process.ts";
import { checkHelloProjection } from "./hello.ts";
import { independentTrials } from "./independent.ts";
import { loopback } from "./pair.ts";
import { writing } from "./writing.ts";
import { failures, rejectChanges } from "./failures.ts";
import { skillTrials } from "./skills.ts";

const temp = mkdtempSync(join(tmpdir(), "nm-native-"));
const home = join(temp, "临时 用户");
const cwd = join(home, "雨过 天晴");
const root = join(home, "写作 工具");
const config = join(root, "作者 偏好.txt");
const shells: Shell[] = win ? ["direct", "cmd.exe", "PowerShell"] : ["direct"];
const first = "1.0.0",
  second = "1.1.0";

function build(number: string): string {
  const dir = join(temp, "构建 包-" + number);
  execFileSync(process.execPath, [resolve(import.meta.dirname, "../native/build.ts"), dir, number], {
    stdio: "inherit",
    timeout: 240000
  });
  const name = "narrative-maestro-" + number + "-" + process.platform + "-" + process.arch + ".tar.gz";
  const archive = join(dir, name);
  assert.equal(readFileSync(join(dir, "SHA256SUMS"), "utf8"), fileHash(archive) + "  " + name + "\n");
  const destination = join(dir, "安装 包");
  mkdirSync(destination);
  const tar = win ? join(system, "tar.exe") : "/usr/bin/tar";
  execFileSync(tar, ["-xzf", join("..", name)], { cwd: destination, stdio: "inherit" });
  const bundle = manifest.parse(JSON.parse(readFileSync(join(destination, "manifest.json"), "utf8")));
  assert.equal(bundle.version, number);
  assert.equal(releaseFiles(bundle).includes(windowsStore), win);
  assert.equal(releaseFiles(bundle).includes(windowsReminder), false);
  assert.equal(releaseFiles(bundle).includes(windowsUse), win);
  if (win) {
    const older = {
      [client]: bundle.files[client],
      [notice]: bundle.files[notice],
      [windowsStore]: bundle.files[windowsStore]
    };
    assert.deepEqual(releaseFiles(manifest.parse({ ...bundle, files: older })), [
      client,
      notice,
      windowsStore
    ]);
    const previous = { ...older, [windowsReminder]: bundle.files[client] };
    assert.deepEqual(releaseFiles(manifest.parse({ ...bundle, files: previous })), [
      client,
      notice,
      windowsStore,
      windowsReminder
    ]);
    assert.equal(
      manifest.safeParse({ ...bundle, files: { ...older, [windowsUse]: bundle.files[windowsUse] } }).success,
      true
    );
    assert.equal(
      manifest.safeParse({ ...bundle, files: { ...previous, [windowsUse]: bundle.files[client] } }).success,
      false
    );
  }
  const prior = { ...bundle, files: { [client]: bundle.files[client], [notice]: bundle.files[notice] } };
  assert.deepEqual(releaseFiles(manifest.parse(prior)), [client, notice]);
  return destination;
}

const program = (dir: string, answers: string[], status = 0) =>
  runChild({ cwd, exe: join(dir, setup), input: answers.join("\r\n") + "\r\n", status });
function current(number: string) {
  const row = readRegistration(root);
  assert.ok(row);
  if (win) assert.equal(fileHash(join(dirname(row.path), windowsStore)), row.package.files[windowsStore]);
  if (win) assert.ok(!existsSync(join(dirname(row.path), windowsReminder)));
  assert.equal(row.path, installPath(realpathSync.native(root), number));
  assert.equal(fileHash(row.path), row.package.files[client]);
  return row;
}
async function offline(number: string, shell: Shell) {
  const { path } = current(number);
  const read = (arg: string) => runChild({ exe: path, shell, cwd, args: [arg] });
  assert.equal((await read("--version")).trimEnd(), "Narrative Maestro " + number + " v2");
  const result = await read("doctor");
  assert.ok(result.includes(path) && result.includes("作品授权未核实"));
  console.log("原生进程", shell, path, "离线诊断通过");
}
async function rejected(dir: string) {
  const original = readFileSync(join(root, receipt));
  const attempt = async () => {
    await program(dir, ["1", root, "YES"], 1);
    assert.deepEqual(readFileSync(join(root, receipt)), original);
    await offline(first, "direct");
  };
  const file = join(dir, "manifest.json");
  const data = readFileSync(file, "utf8");
  const wrong = data.replace('"' + process.platform + '"', win ? '"linux"' : '"win32"');
  assert.notEqual(data, wrong);
  writeFileSync(file, wrong);
  await attempt();
  writeFileSync(file, data);
  const app = join(dir, client);
  const backup = app + ".test";
  renameSync(app, backup);
  writeFileSync(app, "bad");
  await attempt();
  unlinkSync(app);
  renameSync(backup, app);
  const elsewhere = join(temp, "其他目录");
  mkdirSync(elsewhere);
  const link = dirname(installPath(root, second));
  symlinkSync(elsewhere, link, win ? "junction" : "dir");
  await attempt();
  assert.ok(!existsSync(join(elsewhere, client)));
  unlinkSync(link);
  console.log("错平台、损坏包与链接替换均被拒绝，原安装可运行");
}

// 与升级分开，在另一套一次性安装中核实操作系统本身是否会保护运行中的文件。
async function removalControl(source: string, server: Awaited<ReturnType<typeof loopback>>) {
  const sample = join(home, "卸载对照");
  await program(source, ["1", sample, "1", String(server.port), "YES"]);
  const row = readRegistration(sample);
  assert.ok(row);
  await server.changeWhilePaired(row, cwd, async () => {
    assert.equal(versionInUse(row), true);
    await program(source, ["3", sample, "YES"]);
    assert.ok(!readRegistration(sample));
    for (const name of releaseFiles(row.package))
      assert.equal(fileHash(join(dirname(row.path), name)), row.package.files[name]);
    assert.equal(versionInUse(row), true);
    // 只对上面已卸载、仍等待输入的本次测试程序做对照，不再使用此目录。
    assert.equal(row.path, installPath(realpathSync.native(sample), first));
    try {
      unlinkSync(row.path);
      console.log("同机对照，Windows 允许运行中移除旧程序");
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "EBUSY" && code !== "EPERM" && code !== "EACCES") throw error;
      console.log("同机对照，Windows 拒绝运行中移除旧程序", code);
    }
  });
  assert.equal(versionInUse(row), false);
}

async function check(): Promise<void> {
  console.log("原生系统", version(), release(), machine(), process.platform, process.arch);
  if (win) {
    assert.ok(checkHelloProjection(), "未能加载 Windows 本人确认接口或缺少输入时未停止");
    console.log("Windows Hello 类型加载和空输入退出通过，未创建凭据，未验证本人");
  }
  mkdirSync(home);
  mkdirSync(cwd);
  // 当前目录和 PATH 的同名文件都无法代替登记入口，工作区内也没有 Node 或 pnpm。
  const fake = join(cwd, client);
  if (win) {
    copyFileSync(join(system, "where.exe"), fake);
    copyFileSync(join(system, "where.exe"), join(cwd, windowsStore));
    copyFileSync(join(system, "where.exe"), join(cwd, windowsReminder));
  } else {
    writeFileSync(fake, "#!/bin/sh\necho wrong > seen\nexit 91\n");
    chmodSync(fake, 0o700);
  }
  writeFileSync(join(cwd, receipt), "{}");
  const a = build(first),
    b = build(second);
  const server = await loopback();
  try {
    await skillTrials(cwd, a, b);
    assert.equal(server.count(), 0);
    await program(a, ["1", root, "1", "", "NO"]);
    assert.ok(!existsSync(root));
    const installed = await program(a, ["1", root, "1", "", "YES"]);
    assert.ok(installed.includes("连接另一台电脑"));
    const row = current(first);
    assert.equal(row.entry.target, null);
    writeFileSync(config, "我的设置");
    for (const shell of shells) {
      await offline(first, shell);
      await runChild({ cwd, exe: row.path, shell, args: ["connect"], status: 2 });
    }
    assert.ok(!existsSync(join(cwd, ".maestro-reminders")));
    for (const args of [
      ["--api", "http://127.0.0.1:" + String(server.port)],
      ["connect", "--config", "foreign"],
      ["doctor", "--jsonl"]
    ]) {
      await runChild({ cwd, exe: row.path, args, status: 2 });
    }
    await program(a, ["2", root, "1", String(server.port), "YES"]);
    const configured = current(first);
    const registration = join(root, receipt);
    const original = readFileSync(registration, "utf8");
    try {
      const changed = original.replace('"codex"', '"claude_code"');
      assert.ok(changed !== original);
      writeFileSync(registration, changed);
      for (const op of ["doctor", "connect"])
        await runChild({ cwd, exe: configured.path, args: [op], status: 2 });
    } finally {
      writeFileSync(registration, original);
    }
    assert.ok(configured.entry.entry_id !== row.entry.entry_id);
    await program(a, ["1", root, "YES"]);
    assert.deepEqual(current(first).entry, configured.entry);
    await rejected(b);
    await program(b, ["4", root, "1", "未升级", "CREATE", "", ""], 1);
    assert.ok(!existsSync(join(root, "requests")));
    assert.deepEqual(current(first), configured);
    assert.equal(server.count(), 0);
    for (const shell of shells) await server.pair(configured, cwd, shell);
    if (!win) await server.pair(configured, cwd, "direct", false);
    const occupied = join(home, "占用中的旧版");
    await program(a, ["1", occupied, "1", String(server.port), "YES"]);
    const live = readRegistration(occupied);
    assert.ok(live);
    assert.notEqual(configured.entry.entry_id, live.entry.entry_id);
    // 回环拒绝时程序同样会输出一整行。这里绝不能进入升级回调。
    let entered = false;
    await server.separate(
      (_request, reply) => {
        reply(400, {});
      },
      async () => {
        await assert.rejects(
          server.changeWhilePaired(live, cwd, () => {
            entered = true;
            return Promise.resolve();
          }),
          /公开码或委托校验失败|首行后进程已退出/u
        );
      }
    );
    assert.equal(entered, false);
    console.log("错误首行未进入升级回调");
    if (win) assert.equal(versionInUse(live), false);
    await server.changeWhilePaired(live, cwd, async () => {
      if (win) assert.equal(versionInUse(live), true);
      await program(b, ["1", occupied, "YES"]);
      assert.equal(readRegistration(occupied)?.package.version, second);
      if (win) {
        for (const name of releaseFiles(live.package)) {
          assert.equal(fileHash(join(dirname(live.path), name)), live.package.files[name]);
        }
      } else assert.ok(!existsSync(live.path));
    });
    if (win) assert.equal(versionInUse(live), false);
    await program(b, ["3", occupied, "YES"]);
    assert.ok(!readRegistration(occupied));
    console.log("独立安装已配对，升级后原前台拒绝新命令并退出");
    if (win) {
      console.log("升级中仍在用的旧版保持完整，退出后占用已释放");
      await removalControl(a, server);
      const legacy = join(home, "尚无占用文件");
      await program(a, ["1", legacy, "1", "", "YES"]);
      const prior = readRegistration(legacy);
      assert.ok(prior);
      const originalFiles = Object.fromEntries(
        Object.entries(prior.package.files).filter(([name]) => name !== windowsUse)
      );
      const legacyWindow = join(dirname(prior.path), windowsReminder);
      copyFileSync(prior.path, legacyWindow);
      originalFiles[windowsReminder] = fileHash(legacyWindow);
      const older = manifest.parse({ ...prior.package, files: originalFiles });
      const marker = join(dirname(prior.path), windowsUse);
      // 模拟升级已安装的第一版提醒。即使用户在旧版目录里自行创建同名文件也不探测或接管。
      writeFileSync(join(legacy, receipt), encode({ ...prior, package: older }));
      await program(b, ["1", legacy, "YES"]);
      assert.equal(readRegistration(legacy)?.package.version, second);
      assert.equal(readFileSync(marker).length, 0);
      for (const name of releaseFiles(older))
        assert.equal(fileHash(join(dirname(prior.path), name)), older.files[name]);
      await program(b, ["3", legacy, "YES"]);
      assert.ok(!readRegistration(legacy));
      console.log("无法核实提醒占用的旧包及目录内同名用户文件均保留");
    }
    await program(b, ["1", root, "YES"]);
    assert.ok(!existsSync(row.path));
    if (win) assert.ok(!existsSync(join(dirname(row.path), windowsStore)));
    if (win) assert.ok(!existsSync(join(dirname(row.path), windowsReminder)));
    if (win) assert.ok(!existsSync(join(dirname(row.path), windowsUse)));
    const upgraded = current(second);
    assert.deepEqual(upgraded.entry, configured.entry);
    await program(a, ["1", root, "YES"], 1);
    await program(a, ["4", root, "1", "已升级", "CREATE", "", ""], 1);
    assert.ok(!existsSync(join(root, "requests")));
    assert.deepEqual(current(second), upgraded);
    for (const shell of shells) {
      await offline(second, shell);
      await server.pair(upgraded, cwd, shell);
    }
    await server.changeWhilePaired(upgraded, cwd, async () => {
      await program(b, ["2", root, "2", String(server.port), "YES"]);
      assert.notEqual(current(second).entry.entry_id, upgraded.entry.entry_id);
    });
    console.log("更换入口后旧前台未发出下一次请求，进程已退出");
    await server.changeBeforeResponse(current(second), cwd, async () => {
      await program(b, ["2", root, "1", String(server.port), "YES"]);
    });
    const seen = new Set<string>();
    for (const choice of ["1", "2", "3", "4"]) {
      if (choice !== "1") await program(b, ["2", root, choice, String(server.port), "YES"]);
      const selected = current(second);
      assert.ok(!seen.has(selected.entry.entry_id));
      seen.add(selected.entry.entry_id);
      await writing(selected, cwd, server.run);
      await rejectChanges(selected, cwd, server.run);
      if (selected.entry.assistant === "codex") await failures(selected, cwd, server.run);
    }
    await independentTrials(current(second), cwd, server, async (env) => {
      const before = current(second);
      await runChild({
        cwd,
        exe: join(b, setup),
        env,
        input: ["2", root, "1", String(server.port), "YES", ""].join("\r\n")
      });
      assert.notEqual(before.entry.assistant, current(second).entry.assistant);
    });
    const changed = join(dirname(upgraded.path), notice);
    appendFileSync(changed, "\n个人注释");
    await program(b, ["3", root, "YES"]);
    assert.ok(!existsSync(upgraded.path) && !existsSync(join(root, receipt)));
    if (win) assert.ok(!existsSync(join(dirname(upgraded.path), windowsStore)));
    if (win) assert.ok(!existsSync(join(dirname(upgraded.path), windowsReminder)));
    if (win) assert.ok(!existsSync(join(dirname(upgraded.path), windowsUse)));
    assert.equal(readFileSync(config, "utf8"), "我的设置");
    assert.ok(readFileSync(changed, "utf8").endsWith("个人注释"));
    assert.ok(!existsSync(join(cwd, "seen")));
    console.log("取消、未配置、重复安装、升级、拒绝降级与卸载通过。用户文件和改写内容保留。");
  } finally {
    await server.close();
  }
}

try {
  if (process.argv[2] === "--remote" || process.argv[2] === "--writer") {
    assert.equal(process.argv[2], win ? "--remote" : "--writer");
    console.log("专用连接验收", version(), release(), machine(), process.platform, process.arch);
    const { platformCheck } = await import("../remote-check/platform.ts");
    await platformCheck(join(temp, "lab"), build(second));
  } else await check();
} finally {
  rmSync(temp, { recursive: true, force: true, maxRetries: 3 });
  assert.ok(!existsSync(temp));
  console.log("专属临时用户、测试包与回环服务已清理");
}
