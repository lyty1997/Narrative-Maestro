/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在隔离环境中用真实浏览器验证 Outline 页面到 API 的版本冲突和读写链。
 * 使用前准备本机 Web/API、隔离数据库中的空项目和 dev 账号，并设置 OUTLINE_E2E_BASE_URL、
 * OUTLINE_E2E_PROJECT_ID、OUTLINE_E2E_EMAIL、OUTLINE_E2E_PASSWORD、OUTLINE_E2E_CHROME 与
 * OUTLINE_E2E_ALLOW_WRITE=1；可选 OUTLINE_E2E_ARTIFACT_DIR、OUTLINE_E2E_NO_SANDBOX=1。
 * 成功时删除测试节点；失败时保留测试现场。此脚本不在无浏览器和服务的默认 verify 中运行。
 */
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright-core";

const base = process.env["OUTLINE_E2E_BASE_URL"];
const project = process.env["OUTLINE_E2E_PROJECT_ID"];
const email = process.env["OUTLINE_E2E_EMAIL"];
const password = process.env["OUTLINE_E2E_PASSWORD"];
const executablePath = process.env["OUTLINE_E2E_CHROME"];
const artifacts = process.env["OUTLINE_E2E_ARTIFACT_DIR"] ?? join(tmpdir(), "narrative-outline-e2e");
assert.equal(process.env["OUTLINE_E2E_ALLOW_WRITE"], "1", "必须显式声明使用隔离、可写的测试项目");
assert.ok(base && project && email && password && executablePath, "缺少 Outline E2E 环境变量");
const target = new URL(base);
assert.ok(
  target.protocol === "http:" &&
    ["127.0.0.1", "localhost", "[::1]"].includes(target.hostname) &&
    target.origin === base,
  "测试只允许本机 HTTP origin"
);
assert.match(
  project,
  /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u,
  "测试项目必须是小写 UUIDv7"
);
await mkdir(artifacts, { recursive: true });
const path = `/projects/${project}/outline`;
/** @type {{method: string, url: string, body: {revision?: number} | null, key: string | undefined}[]} */
const writes = [];
/** @type {{method: string, url: string, status: number}[]} */
const responses = [];
/** @type {string[]} */
const pageErrors = [];
const browser = await chromium.launch({
  executablePath,
  headless: true,
  args: [
    "--disable-background-networking",
    ...(process.env["OUTLINE_E2E_NO_SANDBOX"] === "1" ? ["--no-sandbox"] : [])
  ]
});
let page;
try {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  page = await ctx.newPage();
  /** @param {import('playwright-core').Page} p */
  const watch = (p) => {
    p.on("request", (req) => {
      if (
        (req.method() !== "GET" && req.url().includes("/api/v1/outlines/")) ||
        (req.method() === "POST" && req.url().includes("/outlines"))
      )
        writes.push({
          method: req.method(),
          url: req.url(),
          body: req.postDataJSON(),
          key: req.headers()["idempotency-key"]
        });
    });
    p.on("response", (res) => {
      if (res.url().includes("/api/v1/outlines/") || res.url().includes("/outline"))
        responses.push({ method: res.request().method(), url: res.url(), status: res.status() });
    });
    p.on("pageerror", (e) => pageErrors.push(e.message));
  };
  watch(page);
  await page.goto(base + path);
  await page.getByLabel("邮箱").fill(email);
  await page.getByLabel("密码").fill(password);
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await page.getByRole("heading", { name: "大纲规划" }).waitFor();
  const readTree = async () => {
    const response = await ctx.request.get(base + `/api/v1/projects/${project}/outline`);
    assert.equal(response.status(), 200, await response.text());
    return (await response.json()).data;
  };
  assert.equal((await readTree()).nodes.length, 0, "浏览器验收只允许对空的隔离测试项目执行写入");
  await page.getByRole("button", { name: "写第一段大纲" }).click();
  let create = page.getByRole("form", { name: "创建大纲段落" });
  await create.getByLabel("标题").fill("E2E 根");
  const firstResponse = page.waitForResponse(
    (r) => r.request().method() === "POST" && r.url().endsWith("/outlines")
  );
  await create.getByRole("button", { name: "添加段落", exact: true }).click();
  const first = await firstResponse;
  assert.equal(first.status(), 201, await first.text());
  const root = (await first.json()).data;
  assert.equal(root.title, "E2E 根");
  await page.getByRole("region", { name: "当前段落" }).getByRole("heading", { name: "E2E 根" }).waitFor();
  await page.getByRole("button", { name: "继续新建" }).click();
  await create.getByLabel("标题").fill("E2E 子");
  assert.equal(await create.getByLabel("上级段落").inputValue(), root.id);
  const secondResponse = page.waitForResponse(
    (r) => r.request().method() === "POST" && r.url().endsWith("/outlines")
  );
  await create.getByRole("button", { name: "添加段落", exact: true }).click();
  const second = await secondResponse;
  assert.equal(second.status(), 201, await second.text());
  const child = (await second.json()).data;
  assert.equal(child.parent_id, root.id);
  await page.getByRole("region", { name: "当前段落" }).getByRole("heading", { name: "E2E 子" }).waitFor();
  await page.getByRole("button", { name: "收起", exact: true }).click();
  let form = page.getByRole("form", { name: "编辑大纲段落" });
  await form.getByLabel("标题").fill("E2E 子已编辑");
  await form.getByLabel("正文").fill("正文真实往返");
  assert.equal(await form.getByLabel("排列顺序").isVisible(), false);
  await form.getByText("更多设置（可选）").click();
  await form.getByLabel("排列顺序").fill("7");
  assert.doesNotMatch(await form.innerText(), /JSON|Metadata|node_type/iu);
  const editResponse = page.waitForResponse(
    (r) => r.request().method() === "PATCH" && r.url().endsWith("/" + child.id)
  );
  await form.getByRole("button", { name: "保存", exact: true }).click();
  const edited = await editResponse;
  assert.equal(edited.status(), 200, await edited.text());
  assert.equal(Object.hasOwn(edited.request().postDataJSON(), "metadata"), false);
  const saved = (await edited.json()).data;
  assert.equal(saved.order_index, 7);
  assert.deepEqual(saved.metadata, child.metadata);
  await page
    .getByRole("region", { name: "当前段落" })
    .getByRole("heading", { name: "E2E 子已编辑" })
    .waitFor();
  const secondTab = await ctx.newPage();
  watch(secondTab);
  await secondTab.goto(base + path);
  await secondTab.getByRole("button", { name: "E2E 子已编辑" }).click();
  let form2 = secondTab.getByRole("form", { name: "编辑大纲段落" });
  await form2.getByLabel("标题").fill("E2E 本地冲突值");
  await form.getByLabel("标题").fill("E2E 服务端版本");
  const advancePromise = page.waitForResponse(
    (r) => r.request().method() === "PATCH" && r.url().endsWith("/" + child.id)
  );
  await form.getByRole("button", { name: "保存", exact: true }).click();
  const advanced = await advancePromise;
  assert.equal(advanced.status(), 200, await advanced.text());
  await page
    .getByRole("region", { name: "当前段落" })
    .getByRole("heading", { name: "E2E 服务端版本" })
    .waitFor();
  const beforeStalePatch = writes.length;
  const stalePatch = secondTab.waitForResponse(
    (r) => r.request().method() === "PATCH" && r.url().endsWith("/" + child.id)
  );
  await form2.getByRole("button", { name: "保存", exact: true }).click();
  const patchConflict = await stalePatch;
  assert.equal(patchConflict.status(), 409, await patchConflict.text());
  let dialog = secondTab.getByRole("dialog", { name: "这段大纲有两个版本" });
  await dialog.waitFor();
  assert.match(await dialog.innerText(), /E2E 本地冲突值/);
  assert.match(await dialog.innerText(), /E2E 服务端版本/);
  assert.equal(writes.length, beforeStalePatch + 1, "PATCH 冲突后不得自动重写");
  assert.equal((await readTree()).nodes[0].children[0].title, "E2E 服务端版本");
  assert.equal(writes.length, beforeStalePatch + 1, "读取冲突结果期间不得自动重写");
  await dialog.getByRole("button", { name: "打开最新版本" }).click();
  await dialog.waitFor({ state: "hidden" });
  assert.equal(await form2.getByLabel("标题").inputValue(), "E2E 服务端版本");
  assert.equal(writes.length, beforeStalePatch + 1, "打开最新版本不得发写请求");
  await form2.getByLabel("标题").fill("E2E 手工重做");
  const redoPromise = secondTab.waitForResponse(
    (r) => r.request().method() === "PATCH" && r.url().endsWith("/" + child.id)
  );
  await form2.getByRole("button", { name: "保存", exact: true }).click();
  const redo = await redoPromise;
  assert.equal(redo.status(), 200, await redo.text());
  await secondTab
    .getByRole("region", { name: "当前段落" })
    .getByRole("heading", { name: "E2E 手工重做" })
    .waitFor();
  const beforeStaleDelete = writes.length;
  const staleDelete = page.waitForResponse(
    (r) => r.request().method() === "POST" && r.url().endsWith("/" + child.id + "/delete")
  );
  await page.getByRole("button", { name: "删除段落", exact: true }).click();
  await page.getByRole("button", { name: "确认删除", exact: true }).click();
  const deleteConflict = await staleDelete;
  assert.equal(deleteConflict.status(), 409, await deleteConflict.text());
  dialog = page.getByRole("dialog", { name: "这段大纲有两个版本" });
  await dialog.waitFor();
  assert.match(await dialog.innerText(), /E2E 服务端版本/);
  assert.match(await dialog.innerText(), /E2E 手工重做/);
  assert.equal(writes.length, beforeStaleDelete + 1, "删除冲突后不得自动重写");
  assert.equal((await readTree()).nodes[0].children[0].title, "E2E 手工重做");
  assert.equal(writes.length, beforeStaleDelete + 1, "读取删除冲突结果期间不得自动重写");
  const failedDelete = writes.at(-1);
  assert.ok(failedDelete?.body, "缺少删除冲突请求");
  await dialog.getByRole("button", { name: "打开最新版本" }).click();
  await dialog.waitFor({ state: "hidden" });
  assert.equal(writes.length, beforeStaleDelete + 1, "加载删除冲突不得写入");
  await page.getByRole("button", { name: "删除段落", exact: true }).click();
  const deletedPromise = page.waitForResponse(
    (r) => r.request().method() === "POST" && r.url().endsWith("/" + child.id + "/delete")
  );
  await page.getByRole("button", { name: "确认删除", exact: true }).click();
  const deleted = await deletedPromise;
  assert.equal(deleted.status(), 200, await deleted.text());
  const confirmedDelete = writes.at(-1);
  assert.ok(confirmedDelete?.body, "缺少确认后的删除请求");
  assert.notEqual(confirmedDelete.key, failedDelete.key);
  assert.notEqual(confirmedDelete.body.revision, failedDelete.body.revision);
  await page.getByRole("heading", { name: "选择一段大纲" }).waitFor();
  assert.equal(await page.getByRole("form", { name: "编辑大纲段落" }).count(), 0);
  const tree = await readTree();
  assert.equal(tree.nodes.length, 1);
  assert.equal(tree.nodes[0].id, root.id);
  assert.equal(tree.nodes[0].children.length, 0);
  const desktop = await page.evaluate(() => ({
    viewport: innerWidth,
    document: document.documentElement.scrollWidth
  }));
  assert.equal(desktop.viewport, 1440);
  assert.ok(desktop.document <= desktop.viewport);
  await page.screenshot({ path: join(artifacts, "desktop.png"), fullPage: true });
  const mobile = await ctx.newPage();
  await mobile.setViewportSize({ width: 390, height: 844 });
  watch(mobile);
  await mobile.goto(base + path);
  await mobile.getByRole("heading", { name: "大纲规划" }).waitFor();
  await mobile.getByRole("button", { name: "E2E 根" }).click();
  const title = mobile.getByRole("form", { name: "编辑大纲段落" }).getByLabel("标题");
  await title.waitFor();
  assert.ok(
    await title.evaluate((node) => {
      const rect = node.getBoundingClientRect();
      return rect.top >= 0 && rect.bottom <= innerHeight && document.activeElement === node;
    }),
    "选中大纲后应直接定位到标题"
  );
  const metrics = await mobile.evaluate(() => ({
    viewport: innerWidth,
    document: document.documentElement.scrollWidth
  }));
  assert.equal(metrics.viewport, 390);
  assert.ok(metrics.document <= metrics.viewport, JSON.stringify(metrics));
  await mobile.screenshot({ path: join(artifacts, "mobile.png"), fullPage: true });
  // 成功路径把唯一剩余的根节点也删掉，使隔离 fixture 可重跑；失败时保留现场供诊断。
  await page.getByRole("button", { name: "E2E 根" }).click();
  await page.getByRole("button", { name: "删除段落", exact: true }).click();
  const rootDeletePromise = page.waitForResponse(
    (r) => r.request().method() === "POST" && r.url().endsWith("/" + root.id + "/delete")
  );
  await page.getByRole("button", { name: "确认删除", exact: true }).click();
  const rootDelete = await rootDeletePromise;
  assert.equal(rootDelete.status(), 200, await rootDelete.text());
  assert.equal((await readTree()).nodes.length, 0);
  assert.deepEqual(pageErrors, [], "浏览器页面不得出现未捕获异常");
  console.log(
    JSON.stringify(
      {
        result: "PASS",
        root: root.id,
        child: child.id,
        writes,
        responses,
        desktop,
        mobile: metrics,
        artifacts
      },
      null,
      2
    )
  );
} catch (e) {
  console.error("FAILED", e);
  if (page) {
    console.error("PAGE", page.url(), (await page.locator("body").innerText()).slice(0, 5000));
    await page.screenshot({ path: join(artifacts, "failure.png"), fullPage: true });
  }
  process.exitCode = 1;
} finally {
  await browser.close();
}
