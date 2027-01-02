/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：核对键盘、触摸、换页和断线不再上报续期，旧许可仍可逐项收回。
 */

import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { APIRequestContext, BrowserContext, Page } from "playwright-core";
import { z } from "zod";
import { CLI_GRANT_ACTIVITY_PATH, CliGrantSchema, type CliGrant } from "@narrative-maestro/shared";
import { grantCheck } from "./cli-registration.ts";
import { checkBrowsers, env, open } from "./cli-browser.ts";
import { author, createBook, login, reenter, signOut } from "./cli-author.ts";
import { button, capture } from "./chapter-fixture.ts";
import { historyDialog, catalogPage } from "./cli-catalog-check.ts";
import { longWriting, compatibilityActivity } from "./cli-activity-clock.ts";
import { useSample } from "./cli-manuscript.ts";

const artifacts = await mkdtemp(join(tmpdir(), "nm-cli-activity-"));
console.log("旧版授权核对截图", artifacts);
const code = () => randomBytes(32).toString("base64url");
function watch(context: BrowserContext) {
  let writes = 0;
  context.on("request", (r) => {
    if (new URL(r.url()).pathname === CLI_GRANT_ACTIVITY_PATH) writes++;
  });
  return () => {
    assert.equal(writes, 0, "页面操作不应再主动上报续期");
  };
}

async function focusBook(page: Page, project: string) {
  await page.goto("/projects/" + project + "/chapters");
  await button(page, "外部助手").waitFor();
  await page.bringToFront();
  assert.ok(await page.evaluate(() => document.hasFocus() && document.visibilityState === "visible"));
}

async function unchanged(request: APIRequestContext, grant: CliGrant) {
  const response = await request.get("/api/v1/projects/" + grant.project_id + "/cli-grants");
  assert.equal(response.status(), 200);
  assert.deepEqual(z.object({ data: z.array(CliGrantSchema) }).parse(await response.json()).data, [grant]);
}

await checkBrowsers(async (context, _peer, width) => {
  await useSample(context.request, "雨过长桥 · " + String(width), async (book) => {
    const grant = CliGrantSchema.parse(
      await book.post(book.path + "/cli-grants", "cli.grant.create", {
        pair_code: code(),
        question: "看一看开头。",
        allow: ["discussion"],
        materials: []
      })
    );
    const ids: [string, string] = [
      await book.historicalCatalog(grant.grant_id, code()),
      await book.historicalCatalog(grant.grant_id, code())
    ];
    const silent = watch(context);
    await context.clock.install();
    const page = await context.newPage();
    await focusBook(page, book.id);
    await page.evaluate(() => {
      for (const type of ["click", "input", "touchstart", "keydown"])
        document.dispatchEvent(new Event(type, { bubbles: true }));
    });
    await page.clock.fastForward(31000);
    await page.keyboard.press("Shift");
    const tab = await context.newPage();
    await focusBook(tab, book.id);
    // 逐轮跨过旧客户端的首末次上报窗口，既查网页流量，也查服务端原截止。
    for (let round = 0; round < 10; round++) {
      await context.clock.fastForward(8000);
      await tab.bringToFront();
      await tab.keyboard.press("Shift");
      await page.bringToFront();
      await page.keyboard.press("Shift");
      await context.clock.fastForward(10000);
      silent();
      await context.clock.fastForward(14000);
      silent();
      await unchanged(context.request, grant);
    }
    await tab.bringToFront();
    await tab.keyboard.press("Shift");
    await tab.close();
    await focusBook(page, book.id);
    await page.clock.fastForward(31000);
    const dialog = await open(page);
    await dialog.getByText(/旧版授权截止于/u).waitFor();
    const url = env.web + book.path + "/cli-grants";
    const revoke = button(page, "收回授权");
    const check = async (trigger: () => Promise<void>) => {
      const row = await grantCheck(page, url, trigger, () => grant.grant_id);
      assert.equal(row.project_id, book.id);
      assert.equal(row.grant_id, grant.grant_id);
      assert.equal(row.expires_at, grant.expires_at);
      assert.equal(row.state, "active");
      await dialog.getByText(/旧版授权截止于/u).waitFor();
      silent();
    };
    await check(() => page.clock.fastForward(61000));
    await context.setOffline(true);
    await dialog.getByRole("heading", { name: /授权待核实/u }).waitFor();
    assert.ok(await revoke.isDisabled());
    await check(() => context.setOffline(false));
    await capture(artifacts, "grant", dialog);
    // 服务已收回，但丢失回执。只允许网页读回原书，不能以新操作重投。
    const endpoint = url + "/" + grant.grant_id + "/revoke";
    let sent = 0;
    let committed = false;
    page.on("request", (r) => {
      if (r.url() === endpoint && r.method() === "POST") sent++;
    });
    await page.route(
      endpoint,
      async (route) => {
        const response = await route.fetch();
        try {
          assert.equal(response.status(), 200);
          const { data } = z.object({ data: CliGrantSchema }).parse(await response.json());
          assert.equal(data.grant_id, grant.grant_id);
          assert.equal(data.state, "revoked");
          committed = true;
        } finally {
          await response.dispose();
        }
        await route.abort("connectionclosed");
      },
      { times: 1 }
    );
    const row = await grantCheck(
      page,
      url,
      () => revoke.click(),
      () => (committed ? grant.grant_id : undefined)
    );
    assert.equal(row.grant_id, grant.grant_id);
    assert.equal(row.project_id, book.id);
    assert.equal(row.state, "revoked");
    await dialog.getByRole("heading", { name: /已收回/u }).waitFor();
    await button(page, "关闭").click();
    await page.close();
    assert.equal(sent, 1);
    const again = await context.newPage();
    await focusBook(again, book.id);
    await (await open(again)).getByRole("heading", { name: /已收回/u }).waitFor();
    await button(again, "关闭").click();
    await again.clock.fastForward(32000);
    await again.goto("/projects");
    const history = await historyDialog(again);
    assert.equal(await history.getByRole("button", { name: "收回书目许可" }).count(), 2);
    await capture(artifacts, "catalog", history);
    await button(again, "关闭").click();
    const before = await catalogPage(context.request);
    await context.setOffline(true);
    await again.waitForFunction(() => !navigator.onLine);
    await again.keyboard.press("Shift");
    await context.setOffline(false);
    await again.waitForFunction(() => navigator.onLine);
    await again.clock.fastForward(32000);
    await compatibilityActivity(context.request, { scope: "catalog", grant_id: ids[0] });
    assert.deepEqual(await catalogPage(context.request), before);
    await historyDialog(again);
    const [recalled] = await Promise.all([
      again.waitForResponse(
        (r) =>
          r.request().method() === "POST" &&
          ids.some((id) => new URL(r.url()).pathname === "/api/v1/cli-catalog-grants/" + id + "/revoke")
      ),
      button(again, "收回书目许可").first().click()
    ]);
    assert.equal(recalled.status(), 200);
    await history
      .getByRole("heading", { name: /已收回/u })
      .first()
      .waitFor();
    await again.clock.fastForward(32000);
    const first = await catalogPage(context.request);
    assert.ok(first.page.next_cursor);
    const second = await catalogPage(context.request, first.page.next_cursor);
    const rows = [...first.data, ...second.data];
    assert.deepEqual(rows.map((row) => row.grant_id).sort(), ids.toSorted());
    assert.equal(rows.find((row) => recalled.url().includes(row.grant_id))?.state, "revoked");
    assert.equal(rows.find((row) => !recalled.url().includes(row.grant_id))?.state, "active");
    assert.equal(await history.getByRole("button", { name: "收回书目许可" }).count(), 1);
    await button(again, "关闭").click();
    await reenter(again);
    await historyDialog(again);
    await history
      .getByRole("heading", { name: /登录已结束/u })
      .first()
      .waitFor();
    assert.equal(await button(again, "收回书目许可").count(), 0);
    await again.close();
    silent();
    console.log("双页十轮、关闭重开、历史两份、断线恢复和退出均未上报续期", width);
  });
});

await checkBrowsers(async (context, _peer, width) => {
  await context.clock.install();
  await longWriting(context, width);
});

await checkBrowsers(
  async (context, peer, width) => {
    const title = "灯火与山色 · " + String(width);
    const twin = await author(peer.request, title, true);
    const a = await author(context.request, title);
    const other = await createBook(a.post, title + " · 下册");
    const grants: CliGrant[] = [];
    for (const project_id of [a.project.id, other.id]) {
      const row = CliGrantSchema.parse(
        await a.post("/api/v1/projects/" + project_id + "/cli-grants", "cli.grant.create", {
          pair_code: code(),
          question: "讨论下一章",
          allow: ["discussion"],
          materials: []
        })
      );
      grants.push(row);
    }
    const silent = watch(context);
    await context.clock.install();
    const page = await context.newPage();
    await focusBook(page, a.project.id);
    // 无头浏览器不会像桌面一样自动挂起其他标签，分别控制可见性和焦点，仍用真实设备事件。
    for (const property of ["visibilityState", "hasFocus"]) {
      await page.evaluate((key) => {
        Object.defineProperty(document, key, {
          value: key === "visibilityState" ? "hidden" : () => false,
          configurable: true
        });
      }, property);
      await page.keyboard.press("Shift");
      await page.evaluate((key) => Reflect.deleteProperty(document, key), property);
    }
    await page.clock.fastForward(31000);
    silent();
    await page.keyboard.press("Shift");
    await focusBook(page, other.id);
    await page.clock.fastForward(31000);
    await page.touchscreen.tap(2, 2);
    await page.keyboard.press("Shift");
    for (const grant of grants) await unchanged(context.request, grant);
    const tab = await context.newPage();
    await tab.goto("/projects");
    await signOut(tab);
    await page.getByLabel("邮箱").waitFor();
    await login(context.request, true);
    await focusBook(page, twin.project.id);
    await page.keyboard.press("Shift");
    await page.clock.fastForward(31000);
    assert.equal((await page.request.get(a.path + "/cli-grants")).status(), 404);
    silent();
    console.log("不可见及失焦、两书换页、触摸、同登录另一页退出后换至同名作品", width);
  },
  [1440, 390],
  true
);
