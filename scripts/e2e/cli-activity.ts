/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：从受管网页核验真实前台操作、原授权截止和空闲自动收回。
 */

import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { Page, Request, Response } from "playwright-core";
import {
  CLI_GRANT_ACTIVITY_PATH,
  CliGrantActivitySchema,
  CliGrantSchema,
  CliCatalogGrantSchema,
  ProjectResourceSchema,
  type CliGrantActivity
} from "@narrative-maestro/shared";
import { checkBrowsers, open } from "./cli-browser.ts";
import { author, login, reenter, signOut } from "./cli-author.ts";
import { button } from "./chapter-fixture.ts";
import { longWriting } from "./cli-activity-clock.ts";

const artifacts = await mkdtemp(join(tmpdir(), "nm-cli-activity-"));
console.log("自动收回截图", artifacts);
const path = (r: Request | Response): string => new URL(r.url()).pathname;
const posted = (r: Request | Response) => path(r) === CLI_GRANT_ACTIVITY_PATH;
const code = () => randomBytes(32).toString("base64url");

async function focusBook(page: Page, project: string) {
  const current = page.waitForEvent(
    "requestfinished",
    (r) => path(r) === "/api/v1/projects/" + project + "/cli-grants"
  );
  await page.goto("/projects/" + project + "/chapters");
  await button(page, "外部助手").waitFor();
  assert.ok((await (await current).response())?.ok());
  await page.bringToFront();
  assert.ok(await page.evaluate(() => document.hasFocus() && document.visibilityState === "visible"));
}

await checkBrowsers(async (context, _peer, width) => {
  const a = await author(context.request, "雨过长桥 · " + String(width));
  const grant = CliGrantSchema.parse(
    await a.post(a.path + "/cli-grants", "cli.grant.create", {
      pair_code: code(),
      question: "看一看开头。",
      allow: ["discussion"],
      materials: []
    })
  );
  const catalog = "/api/v1/cli-catalog-grants";
  const books = [];
  for (let i = 0; i < 2; i++) {
    const row = CliCatalogGrantSchema.parse(
      await a.post(catalog, "cli.catalog.authorize", {
        pair_code: code(),
        project_ids: [a.project.id]
      })
    );
    books.push(row.grant_id);
  }
  const traffic: CliGrantActivity[] = [];
  const keys = new Set<string | undefined>();
  context.on("request", (r) => {
    if (!posted(r)) return;
    keys.add(r.headers()["idempotency-key"]);
    traffic.push(CliGrantActivitySchema.parse(r.postDataJSON()));
  });
  await context.clock.install();
  const page = await context.newPage();
  await focusBook(page, a.project.id);
  await page.evaluate(() => {
    for (const type of ["click", "input", "touchstart", "keydown"])
      document.dispatchEvent(new Event(type, { bubbles: true }));
  });
  await page.clock.fastForward(31000);
  assert.equal(traffic.length, 0);
  const first = page.waitForResponse(posted, { timeout: 4000 });
  await page.keyboard.press("Shift");
  const sent = await first.catch(() => null);
  assert.ok(sent?.ok(), "网页已显示有效单书授权，前台可信键盘操作未上报");
  const expected = { scope: "project", project_id: a.project.id, grant_id: grant.grant_id };
  assert.deepEqual(traffic, [expected]);
  const tab = await context.newPage();
  await focusBook(tab, a.project.id);
  // 两页同一时刻取出末次输入，必须看到前一事务的结果。
  const rounds = 10;
  for (let round = 1; round <= rounds; round++) {
    // 把两次输入放在窗口内。即使异步登记晚于两次快进，也不能把新输入快进成休眠整轮的旧操作。
    await context.clock.fastForward(8000);
    await tab.bringToFront();
    await tab.keyboard.press("Shift");
    await page.bringToFront();
    await page.keyboard.press("Shift");
    await page.clock.fastForward(10000);
    assert.equal(traffic.length, round);
    const next = context.waitForEvent("response", posted).catch(() => null);
    await context.clock.fastForward(14000);
    assert.ok((await next)?.ok(), `双页第 ${String(round)} 轮没有成功收到末次操作回执`);
  }
  // 关闭仍有活动的标签，再重开同一本书。尚未发出的末次输入随页面销毁。
  await tab.bringToFront();
  await tab.keyboard.press("Shift");
  await tab.close();
  await focusBook(page, a.project.id);
  await page.clock.fastForward(31000);
  assert.deepEqual(
    traffic,
    Array.from({ length: rounds + 1 }, () => expected)
  );
  console.log("同登录首发一次，双页并发的十轮末次操作每轮一次", width);

  const dialog = await open(page);
  await dialog.getByText(/若无新操作，将于.+自动收回/u).waitFor();
  assert.ok(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
  await dialog.screenshot({ path: join(artifacts, String(width) + "-grant.png"), animations: "disabled" });
  await button(page, "收回授权").click();
  await dialog.getByRole("heading", { name: /已收回/u }).waitFor();
  console.log("原页面确认收回", width);
  await page.clock.fastForward(31000);
  await button(page, "关闭").click();
  await page.close();
  console.log("已关闭全部书页", width);

  const again = await context.newPage();
  await focusBook(again, a.project.id);
  const old = traffic.length;
  await (await open(again)).getByRole("heading", { name: /已收回/u }).waitFor();
  await button(again, "关闭").click();
  await again.clock.fastForward(32000);
  assert.equal(traffic.length, old);
  console.log("重开仅见已收回且无旧上报", width);
  const loaded = again.waitForEvent("requestfinished", (r) => path(r) === catalog);
  await again.goto("/projects");
  await button(again, "允许查找书名").waitFor();
  assert.ok((await (await loaded).response())?.ok());
  console.log("已加载书目列表", width);
  const both = books.map((id) =>
    again.waitForResponse(
      (r) => posted(r) && CliGrantActivitySchema.parse(r.request().postDataJSON()).grant_id === id
    )
  );
  await button(again, "允许查找书名").click();
  for (const pending of both) assert.ok((await pending).ok());
  const picker = again.getByRole("dialog", { name: "允许查找书名" });
  await picker
    .getByText(/若无新操作，将于.+自动收回/u)
    .first()
    .waitFor();
  await picker.screenshot({ path: join(artifacts, String(width) + "-catalog.png"), animations: "disabled" });
  assert.deepEqual(
    traffic
      .slice(old)
      .map((e) => e.grant_id)
      .sort(),
    [...books].sort()
  );
  assert.ok(traffic.slice(old).every((e) => e.scope === "catalog"));
  await button(again, "关闭").click();
  const count = keys.size;
  await context.setOffline(true);
  await again.waitForFunction(() => !navigator.onLine);
  await again.keyboard.press("Shift");
  const online = again.waitForEvent("requestfinished", (r) => path(r) === catalog);
  await context.setOffline(false);
  await online;
  await again.clock.fastForward(32000);
  assert.equal(traffic.length, count);
  const bookButton = button(again, "允许查找书名");
  await Promise.all([
    ...books.map((id) =>
      again.waitForResponse(
        (r) => posted(r) && CliGrantActivitySchema.parse(r.request().postDataJSON()).grant_id === id
      )
    ),
    bookButton.click()
  ]);
  const [recalled] = await Promise.all([
    again.waitForResponse((r) => path(r).startsWith(catalog + "/") && path(r).endsWith("/revoke")),
    button(again, "收回书目许可").first().click()
  ]);
  assert.ok(recalled.ok());
  const remaining = books.filter((id) => !path(recalled).includes(id));
  assert.equal(remaining.length, 1);
  await picker
    .getByRole("heading", { name: /^已收回/u })
    .first()
    .waitFor();
  const last = again.waitForResponse(posted, { timeout: 4000 }).catch(() => null);
  await again.clock.fastForward(32000);
  const final = await last;
  assert.ok(final, "收回一份书目许可不应丢掉另一份的末次操作");
  assert.ok(final.ok());
  assert.equal(CliGrantActivitySchema.parse(final.request().postDataJSON()).grant_id, remaining[0]);
  assert.equal(traffic.length, count + 3);
  await button(again, "关闭").click();
  assert.ok(!keys.has(undefined) && keys.size === traffic.length);
  await reenter(again);
  await button(again, "允许查找书名").click();
  await again
    .getByRole("heading", { name: /登录已结束/u })
    .first()
    .waitFor();
  assert.equal(await button(again, "收回书目许可").count(), 0);
  await again.close();
  console.log("前台真实操作、同登录多标签首末次、撤权重开、两份书目、断线、登录终止", width);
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
    const other = ProjectResourceSchema.parse(
      await a.post("/api/v1/projects", "project.create", {
        title: title + " · 下册",
        template_id: "xuanhuan",
        guidance_level: "balanced",
        auto_advance: true
      })
    );
    const expected: CliGrantActivity[] = [];
    for (const project_id of [a.project.id, other.id]) {
      const row = CliGrantSchema.parse(
        await a.post("/api/v1/projects/" + project_id + "/cli-grants", "cli.grant.create", {
          pair_code: code(),
          question: "讨论下一章",
          allow: ["discussion"],
          materials: []
        })
      );
      expected.push({ scope: "project", project_id, grant_id: row.grant_id });
    }
    const traffic: CliGrantActivity[] = [];
    context.on("request", (r) => {
      if (posted(r)) traffic.push(CliGrantActivitySchema.parse(r.postDataJSON()));
    });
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
    assert.equal(traffic.length, 0);
    const initial = page.waitForResponse(posted);
    await page.keyboard.press("Shift");
    assert.ok((await initial).ok());
    await page.keyboard.press("Shift");
    await focusBook(page, other.id);
    await page.clock.fastForward(31000);
    assert.equal(traffic.length, 1);
    const otherWrite = page.waitForResponse(posted);
    await page.touchscreen.tap(2, 2);
    assert.ok((await otherWrite).ok());
    await page.keyboard.press("Shift");
    const tab = await context.newPage();
    await tab.goto("/projects");
    await signOut(tab);
    await page.getByLabel("邮箱").waitFor();
    await login(context.request, true);
    await focusBook(page, twin.project.id);
    await page.keyboard.press("Shift");
    await page.clock.fastForward(31000);
    assert.equal((await page.request.get(a.path + "/cli-grants")).status(), 404);
    assert.deepEqual(traffic, expected);
    console.log("不可见及失焦、两书换页、触摸、同登录另一页退出后换至同名作品", width);
  },
  [1440, 390],
  true
);
