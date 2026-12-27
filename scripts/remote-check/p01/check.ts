/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：P01 真实 Chrome 对照。显式选择隔离样例或使用已登记设备的固定 SSH。
 */

import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import { chromium, type BrowserContext } from "playwright-core";
import { paired, type Source } from "./channel.ts";
import { gateway } from "./gateway.ts";
import { page, app, worker } from "./assets.ts";

function synthetic(): Source {
  const sessions = new Map<string, string>();
  return async function* ({ id, port, route, token }) {
    const origin = id + ":" + String(port);
    if (route === "page" || route === "script" || route === "worker")
      yield "ASSET " + Buffer.from({ page, script: app, worker }[route]).toString("base64");
    else if (route === "login") {
      const value = randomBytes(16).toString("hex");
      sessions.set(value, origin);
      yield "SESSION " + value;
    } else if (sessions.get(token) !== origin) yield "DENIED";
    else if (route === "sample") yield 'JSON {"ok":true}';
    else {
      yield "EVENT first";
      await wait(650);
      yield "EVENT second";
    }
  };
}

async function visit(ctx: BrowserContext, url: string, expected: string): Promise<void> {
  const tab = await ctx.newPage();
  tab.on("pageerror", (e) => {
    console.error("page", e.name);
  });
  tab.on("response", (res) => {
    if (res.status() >= 400) console.log("response", new URL(res.url()).pathname, res.status());
  });
  const res = await tab.goto(url, { timeout: 30000 });
  assert.equal(res?.status(), 200);
  await tab.waitForFunction(() => document.querySelector("output")?.hasAttribute("data-result"), undefined, {
    timeout: 55000
  });
  assert.equal(await tab.locator("output").getAttribute("data-result"), expected);
  if (expected === "complete" && url.endsWith("/start") && process.argv[4])
    await tab.screenshot({ path: process.argv[4] });
  assert.equal(
    await tab.evaluate(() => isSecureContext && typeof SharedWorker === "function" && !!navigator.locks),
    true
  );
  console.log(new URL(url).pathname, expected);
}
async function run(): Promise<void> {
  const [mode, root] = process.argv.slice(2);
  const source =
    mode === "--paired" && root ? paired(root) : mode === "--synthetic" ? synthetic() : undefined;
  if (!source) throw Error("指定测试方式");
  const counts = new Map<string, number>();
  const counted: Source = (req) => {
    counts.set(req.route, (counts.get(req.route) ?? 0) + 1);
    return source(req);
  };
  const first = await gateway(counted);
  try {
    const second = await gateway(counted, first.id);
    try {
      const browser = await chromium.launch({ channel: "chrome", headless: true, chromiumSandbox: true });
      try {
        console.log(mode, browser.version());
        const profile = await browser.newContext({ viewport: { width: 830, height: 450 } });
        await visit(profile, first.origin + "/start", "complete");
        await visit(profile, first.origin + "/check", "complete");
        await visit(profile, second.origin + "/check", "signed-out");
        await visit(await browser.newContext(), first.origin + "/check", "signed-out");
        // 另一个来源的拒绝不应注销原网页。换回原页再读，不能补发登录。
        await visit(profile, first.origin + "/check", "complete");
        assert.equal(counts.get("login"), 1);
        assert.equal(counts.get("events"), 3);
        assert.equal(counts.get("sample"), 5);
        assert.equal((await profile.cookies()).length, 0);
        console.log("cookies=0", Object.fromEntries(counts));
      } finally {
        await browser.close();
      }
    } finally {
      await second.close();
    }
  } finally {
    await first.close();
  }
}
run().catch((e: unknown) => {
  console.error(
    "P01 failed",
    e instanceof Error ? e.name : "unknown",
    e instanceof assert.AssertionError ? e.message : ""
  );
  process.exitCode = 1;
});
