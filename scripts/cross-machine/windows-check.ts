/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在专用 Windows 来宾离线核验执行器、系统浏览器和未配对 EXE 的真实 stdio 契约。
 */
import { execFileSync } from "node:child_process";
import { closeSync, mkdtempSync, openSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { userInfo } from "node:os";
import { chromium } from "playwright-core";
import { z } from "zod";
import { directory, inspect, readRegistration } from "../native/files.ts";
import { names, offlineDiscovery } from "./client.ts";
import {
  base,
  checkInstallSpace,
  checkPackage,
  desktopProbe,
  desktopRoot,
  verifyMachine
} from "./desktop.ts";
import { Blocked, builds, guard } from "./lab.ts";

async function browserProbe() {
  const browser = await chromium.launch({ channel: "msedge", chromiumSandbox: true });
  try {
    for (const label of ["甲", "乙"]) {
      const context = await browser.newContext({ acceptDownloads: false });
      try {
        guard(context.pages().length === 0 && (await context.cookies()).length === 0);
        const page = await context.newPage();
        page.setDefaultTimeout(10000);
        await page.setContent("<label>测试身份<input></label>");
        const input = page.getByRole("textbox", { name: "测试身份" });
        guard((await input.inputValue()) === "");
        await input.fill(label);
        guard((await input.inputValue()) === label);
      } finally {
        await context.close();
      }
    }
    return z
      .string()
      .regex(/^\d+(\.\d+){3}$/u)
      .parse(browser.version());
  } finally {
    await browser.close();
  }
}

let step = "identity";
const gui = process.argv.length === 7;
const scope = gui ? "desktop-offline" : "offline";
let result: string | undefined;
try {
  const [instance, build, hash] = z
    .tuple([z.uuid(), z.enum(builds), z.string().regex(/^[a-f0-9]{64}$/u)])
    .parse(process.argv.slice(2, 5));
  guard(gui || process.argv.length === 5);
  verifyMachine(instance);
  const run = process.argv[5] ?? "";
  const user = process.argv[6] ?? "";
  const root = gui ? desktopRoot(run, user, userInfo().username) : base;
  guard(directory(root) === root);
  if (gui) {
    const path = join(root, "desktop-" + build + ".json");
    guard(!inspect(path));
    result = path;
  }
  step = "package";
  const { exe, release } = checkPackage(build, hash);
  step = "disk-space";
  checkInstallSpace(exe, release);
  step = "browser";
  const edge = await browserProbe();
  step = gui ? "desktop-install" : "offline-install";
  const scratch = mkdtempSync(join(root, "check-"));
  try {
    const dest = join(scratch, "offline");
    if (gui)
      await desktopProbe(run, user, exe, dest, (stage) => {
        step = "desktop-" + stage;
      });
    else {
      // 用无密码的普通文件走离线安装，避免 Windows 管道类型识别差异。
      const script = join(scratch, "offline.txt");
      writeFileSync(script, ["6", dest, "0", "YES", ""].join("\n"), { flag: "wx" });
      const fd = openSync(script, "r");
      try {
        execFileSync(exe, [], {
          cwd: scratch,
          windowsHide: true,
          timeout: 60000,
          stdio: [fd, "ignore", "ignore"]
        });
      } finally {
        closeSync(fd);
      }
    }
    const row = readRegistration(dest);
    guard(row && JSON.stringify(row.package) === JSON.stringify(release));
    for (const attempt of [1, 2]) {
      step = "mcp-" + String(attempt);
      await offlineDiscovery(row.path);
    }
  } finally {
    const previous = step;
    step = "cleanup";
    guard(directory(scratch) === scratch);
    rmSync(scratch, { recursive: true, maxRetries: 3 });
    step = previous;
  }
  const summary = JSON.stringify({
    scope,
    build,
    version: release.version,
    edge,
    contexts: 2,
    tools: names.length,
    denied: 2,
    cleanup: true
  });
  if (result) {
    const output = result;
    result = undefined;
    writeFileSync(output, summary, { flag: "wx" });
  }
  console.log(summary);
} catch (error) {
  const summary = JSON.stringify({
    scope,
    ...(error instanceof Blocked ? { blocked: step } : { failed: step })
  });
  console.error(summary);
  process.exitCode = 1;
  if (result) writeFileSync(result, summary, { flag: "wx" });
}
