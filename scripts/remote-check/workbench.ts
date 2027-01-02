/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：用现有配对和独立 Chrome 验证正式工作台静态资源与未登录边界，不提交登录或作品请求体。
 */

import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import { WEB_PROJECTS, WEB_LIST, WEB_ME, WEB_CHUNKS } from "@narrative-maestro/shared";
import { openWorkbench } from "../native/web-gateway.ts";

async function check() {
  const root = process.argv[2];
  if (!root) throw Error();
  const site = await openWorkbench(root);
  console.log("web.open OK");
  try {
    const browser = await chromium.launch({ channel: "chrome", headless: true, chromiumSandbox: true });
    try {
      const ctx = await browser.newContext({ viewport: { width: 1024, height: 640 } });
      const tab = await ctx.newPage();
      const assets = new Set<string>();
      const failures: number[] = [];
      let me = 0;
      tab.on("pageerror", () => failures.push(-1));
      tab.on("response", (r) => {
        const u = new URL(r.url());
        if (u.origin !== site.origin) failures.push(-2);
        else if (u.pathname.startsWith(WEB_CHUNKS) && r.status() === 200) assets.add(u.pathname);
        else if (u.pathname === WEB_ME && r.status() === 401) me++;
        else if (r.status() >= 400) failures.push(r.status());
      });
      const first = await tab.goto(site.origin + WEB_PROJECTS, { waitUntil: "domcontentloaded" });
      await tab.getByRole("button", { name: "首次登录，设置密码" }).waitFor();
      // SharedWorker 的请求不一定归属页面。用独立无凭据请求验证匿名边界。
      assert.equal(
        await tab.evaluate(async (path) => (await fetch(path, { credentials: "omit" })).status, WEB_ME),
        401
      );
      console.log("page / assets / anonymous / errors", first?.status(), assets.size, me, failures);
      assert.equal(first?.status(), 200);
      assert.ok(first.headers()["content-security-policy"]);
      assert.ok(assets.size > 0 && me > 0);
      assert.deepEqual(failures, []);
      await tab.getByText("写作机已连接", { exact: true }).waitFor({ timeout: 10000 });
      // 只查页面实际引用的产物，不能因源码已更新或目录里留着新旧两套资源而误判。
      const referenced = await tab.evaluate(async (prefix) => {
        const names = new Set(
          Array.from(
            document.querySelectorAll("script[src],link[href]"),
            (element) => element.getAttribute("src") ?? element.getAttribute("href") ?? ""
          ).filter((path) => path.startsWith(prefix))
        );
        // 预加载标签不一定被 Chrome 请求。单独取回所有引用，验证响应未被取消或截断。
        let styles = false,
          editor = false;
        for (const path of names) {
          const result = await fetch(path);
          const source = await result.text();
          if (result.status !== 200 || !source.length) throw Error();
          if (
            path.endsWith(".css") &&
            source.includes("periodChoice") &&
            source.includes("periodOptions") &&
            source.includes("@container")
          )
            styles = true;
          if (path.endsWith(".js") && source.includes("periodChoice") && source.includes("periodOptions"))
            editor = true;
        }
        return { count: names.size, styles, editor };
      }, WEB_CHUNKS);
      console.log("referenced assets", referenced);
      assert.ok(referenced.count > 0 && referenced.styles && referenced.editor);
      assert.deepEqual(failures, []);
      if (process.argv[3]) await tab.screenshot({ path: process.argv[3] });
      await ctx.addCookies([{ name: "nm.session", value: "ignored", url: site.origin }]);
      const status = await tab.evaluate(
        async (paths) => {
          return Promise.all(paths.map(async (path) => (await fetch(path)).status));
        },
        [WEB_LIST, "/api/auth/dev-login", "/api/v1/cli-device-pairing", "/api/cli/v1", "/admin"]
      );
      assert.deepEqual(status, [401, 403, 403, 403, 403]);
      const second = await ctx.newPage();
      await second.setViewportSize({ width: 375, height: 640 });
      await second.goto(site.origin + WEB_PROJECTS, { waitUntil: "domcontentloaded" });
      await second.getByText("写作机已连接", { exact: true }).waitFor({ timeout: 10000 });
      assert.ok(await second.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      assert.equal((await ctx.cookies()).length, 1);
      console.log("two pages, anonymous list denied, 4 excluded routes denied", browser.version());
    } finally {
      await browser.close();
    }
  } finally {
    await site.close();
  }
}
check().catch((error: unknown) => {
  console.error("工作台预验未完成", error instanceof Error ? error.name : "error");
  process.exitCode = 1;
});
