/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在本机隔离项目中用真实浏览器验证 Rules 页面、API 和未知结果对账。
 * 必须配置 RULES_E2E_BASE_URL、PROJECT_ID、OTHER_PROJECT_ID、DEFAULT_VOLUME_ID、SECOND_VOLUME_ID、
 * EMAIL、PASSWORD、CHROME 与 RULES_E2E_ALLOW_WRITE=1（变量均带 RULES_E2E_ 前缀）。
 * 只允许本机 HTTP 和空项目；会创建测试规则，不删除数据，调用方负责销毁隔离项目或测试库。
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright-core";

/** @typedef {import('@narrative-maestro/shared').RuleResource} RuleResource */

const base = process.env["RULES_E2E_BASE_URL"];
const project = process.env["RULES_E2E_PROJECT_ID"];
const otherProject = process.env["RULES_E2E_OTHER_PROJECT_ID"];
const defaultVolume = process.env["RULES_E2E_DEFAULT_VOLUME_ID"];
const secondVolume = process.env["RULES_E2E_SECOND_VOLUME_ID"];
const email = process.env["RULES_E2E_EMAIL"];
const password = process.env["RULES_E2E_PASSWORD"];
const executablePath = process.env["RULES_E2E_CHROME"];
const artifacts = process.env["RULES_E2E_ARTIFACT_DIR"] ?? join(tmpdir(), "narrative-rules-e2e");
assert.equal(process.env["RULES_E2E_ALLOW_WRITE"], "1", "必须显式声明使用隔离、可写的测试项目");
assert.ok(
  base && project && otherProject && defaultVolume && secondVolume && email && password && executablePath,
  "缺少 Rules E2E 环境变量"
);
const target = new URL(base);
assert.ok(
  target.protocol === "http:" &&
    ["127.0.0.1", "localhost", "[::1]"].includes(target.hostname) &&
    target.origin === base,
  "测试只允许本机 HTTP origin"
);
const uuidV7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
for (const id of [project, otherProject, defaultVolume, secondVolume]) assert.match(id, uuidV7);
assert.notEqual(project, otherProject);
assert.notEqual(defaultVolume, secondVolume);
await mkdir(artifacts, { recursive: true });

function newId() {
  const bytes = randomBytes(16);
  bytes.writeUIntBE(Date.now(), 0, 6);
  bytes[6] = (bytes.readUInt8(6) & 0x0f) | 0x70;
  bytes[8] = (bytes.readUInt8(8) & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** @template T @param {Promise<T>} promise @param {string} label @param {number} ms */
async function bounded(promise, label, ms = 30_000) {
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} 超时`)), ms);
      })
    ]);
  } finally {
    clearTimeout(timer);
  }
}

const browser = await chromium.launch({
  executablePath,
  headless: true,
  args: [
    "--disable-background-networking",
    ...(process.env["RULES_E2E_NO_SANDBOX"] === "1" ? ["--no-sandbox"] : [])
  ]
});
try {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  /** @type {{method: string, path: string, body: Record<string, unknown>, key: string | null, trace: string | null}[]} */
  const writes = [];
  /** @type {string[]} */
  const pageErrors = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (
      (request.method() === "POST" && url.pathname === `/api/v1/projects/${project}/rules`) ||
      (request.method() === "PATCH" && url.pathname.startsWith("/api/v1/rules/"))
    ) {
      writes.push({
        method: request.method(),
        path: url.pathname,
        body: request.postDataJSON(),
        key: request.headers()["idempotency-key"] ?? null,
        trace: request.headers()["x-trace-id"] ?? null
      });
    }
  });
  page.on("pageerror", (error) => pageErrors.push(error.message));

  await page.goto(`${base}/projects/${project}/rules`);
  await page.getByLabel("邮箱").fill(email);
  await page.getByLabel("密码").fill(password);
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await page.getByRole("heading", { name: "章节安排", exact: true }).waitFor({ timeout: 60_000 });

  /** @param {number} [chapter] @param {string} [volume] @returns {Promise<RuleResource[]>} */
  async function list(chapter, volume) {
    const query = new URLSearchParams({ limit: "20" });
    if (chapter !== undefined) query.set("chapter_number", String(chapter));
    if (volume !== undefined) query.set("volume_id", volume);
    const response = await context.request.get(`${base}/api/v1/projects/${project}/rules?${query}`);
    assert.equal(response.status(), 200, await response.text());
    return (await response.json()).data;
  }
  assert.deepEqual(await list(), [], "浏览器验收只允许对空的隔离测试项目执行写入");
  const otherResponse = await context.request.get(`${base}/api/v1/projects/${otherProject}/rules?limit=20`);
  assert.equal(otherResponse.status(), 200, await otherResponse.text());
  assert.deepEqual((await otherResponse.json()).data, [], "另一个隔离项目也必须为空");

  /** @type {(rule: RuleResource) => void} */
  let markApplied = () => {
    throw new Error("尚未安装创建结果观察器");
  };
  /** @type {() => void} */
  let releaseLost = () => {
    throw new Error("尚未安装响应释放器");
  };
  /** @type {Promise<RuleResource>} */
  const applied = new Promise((resolve) => {
    markApplied = resolve;
  });
  /** @type {Promise<void>} */
  const loseResponse = new Promise((resolve) => {
    releaseLost = () => resolve();
  });
  let interceptCreate = true;
  await page.route("**/api/v1/projects/**/rules", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (
      interceptCreate &&
      request.method() === "POST" &&
      url.pathname === `/api/v1/projects/${project}/rules`
    ) {
      interceptCreate = false;
      const response = await route.fetch();
      assert.equal(response.status(), 201, await response.text());
      const created = (await response.json()).data;
      markApplied(created);
      await loseResponse;
      await route.abort("failed");
      return;
    }
    await route.continue();
  });
  await page.getByRole("button", { name: "创建安排", exact: true }).click();
  let create = page.getByRole("form", { name: "创建章节安排" });
  await create.getByLabel("章节号").fill("1");
  await create.getByRole("button", { name: "创建安排", exact: true }).click();
  const first = await bounded(applied, "首次创建");
  assert.equal(first.volume_id, defaultVolume);
  assert.equal(await page.getByRole("button", { name: /第 1 章/u }).count(), 0, "响应未知前不得乐观插行");
  releaseLost();
  await page.getByText("可能已经创建成功。点“查看创建结果”即可确认，填写的内容会保留。").waitFor();
  await page.getByRole("button", { name: "查看创建结果" }).click();
  await page.getByText(/还没有填写本章细纲/u).waitFor();
  await page.getByRole("button", { name: /第 1 章/u }).waitFor();
  const creates = writes.filter((write) => write.method === "POST");
  assert.equal(creates.length, 2);
  const [originalCreate, replayCreate] = creates;
  assert.ok(originalCreate && replayCreate);
  assert.equal(originalCreate.key, replayCreate.key);
  assert.equal(originalCreate.trace, replayCreate.trace);
  assert.deepEqual(originalCreate.body, replayCreate.body);
  assert.deepEqual(
    (await list(1)).map((item) => item.id),
    [first.id]
  );

  await page.getByRole("button", { name: "继续新建" }).click();
  create = page.getByRole("form", { name: "创建章节安排" });
  await create.getByLabel("章节号").fill("2");
  assert.equal(await create.getByLabel("结尾想留下什么？").isVisible(), false);
  await create.getByText("更多设置（可选）").click();
  await create.getByLabel("所属分卷").selectOption(secondVolume);
  await create.getByLabel("本章细纲").fill("第二章细纲");
  const secondResponse = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" && response.url().endsWith(`/projects/${project}/rules`)
  );
  await create.getByRole("button", { name: "创建安排", exact: true }).click();
  const second = await secondResponse;
  assert.equal(second.status(), 201, await second.text());
  assert.equal((await second.json()).data.volume_id, secondVolume);
  await page.getByRole("button", { name: /第 2 章/u }).waitFor();
  await page.getByRole("region", { name: "新建章节安排" }).getByRole("button", { name: "收起" }).click();

  const csrfResponse = await context.request.get(`${base}/api/auth/csrf`);
  assert.equal(csrfResponse.status(), 200);
  const csrf = (await csrfResponse.json()).data.csrf_token;
  const records = new Map([[1, first]]);
  const secondRecord = (await list(2))[0];
  assert.ok(secondRecord);
  records.set(2, secondRecord);
  const intent = { id: newId(), kind: "suspense", summary: "保留浏览器意图" };
  for (let chapter = 3; chapter <= 23; chapter += 1) {
    /** @type {string} */
    const volume = chapter % 2 === 0 ? secondVolume : defaultVolume;
    /** @type {import('playwright-core').APIResponse} */
    const response = await context.request.post(`${base}/api/v1/projects/${project}/rules`, {
      headers: { "X-CSRF-Token": csrf, "Idempotency-Key": `rule.create:${newId()}`, "X-Trace-Id": newId() },
      data: {
        chapter_number: chapter,
        volume_id: volume,
        detailed_outline: `第${chapter}章细纲`,
        writing_constraints: chapter === 3 ? { pov: "second", nested: { keep: true } } : {},
        hook_design: { ending: "测试钩子", ...(chapter === 3 ? { author_intents: [intent] } : {}) }
      }
    });
    assert.equal(response.status(), 201, await response.text());
    records.set(chapter, (await response.json()).data);
  }

  /** @param {number | null} chapter @param {string | null} volume @param {number} expectedCount */
  async function filter(chapter, volume, expectedCount) {
    const form = page.getByRole("form", { name: "筛选章节安排" });
    if (!(await form.getByLabel("章节号").isVisible())) await form.getByText(/^筛选章节/u).click();
    await form.getByLabel("章节号").fill(chapter === null ? "" : String(chapter));
    await form.getByLabel("按分卷筛选").selectOption(volume ?? "");
    await form.getByRole("button", { name: "应用筛选" }).click();
    await page.waitForFunction(
      (count) => document.querySelectorAll('section[aria-label="章节安排列表"] li').length === count,
      expectedCount
    );
  }
  await filter(null, null, 20);
  assert.equal(await page.getByRole("button", { name: /第 21 章/u }).count(), 0);
  await page.getByRole("button", { name: "加载更多" }).click();
  await page.getByRole("button", { name: /第 21 章/u }).waitFor();
  await filter(3, null, 1);
  assert.equal(await page.getByRole("button", { name: /第 4 章/u }).count(), 0);
  await filter(null, secondVolume, 11);
  await filter(3, defaultVolume, 1);
  await filter(3, secondVolume, 0);
  await page.getByText("没有找到章节安排").waitFor();

  /** @param {string} id @param {number} revision @param {Partial<RuleResource>} fields */
  async function patchFromOutside(id, revision, fields) {
    const response = await context.request.patch(`${base}/api/v1/rules/${id}`, {
      headers: { "X-CSRF-Token": csrf, "X-Trace-Id": newId() },
      data: { revision, ...fields }
    });
    assert.equal(response.status(), 200, await response.text());
    return (await response.json()).data;
  }
  /** @type {{id: string, kind: 'matched' | 'unchanged' | 'diverged'} | null} */
  let patchFault = null;
  await page.route("**/api/v1/rules/**", async (route) => {
    const request = route.request();
    const pathname = new URL(request.url()).pathname;
    if (
      request.method() !== "PATCH" ||
      patchFault === null ||
      pathname !== `/api/v1/rules/${patchFault.id}`
    ) {
      await route.continue();
      return;
    }
    const scenario = patchFault;
    patchFault = null;
    if (scenario.kind !== "unchanged") {
      const response = await route.fetch();
      assert.equal(response.status(), 200, await response.text());
      const updated = (await response.json()).data;
      if (scenario.kind === "diverged")
        await patchFromOutside(scenario.id, updated.revision, { detailed_outline: "其他操作的版本" });
    }
    await route.abort("failed");
  });
  /** @param {number} chapter */
  async function selectChapter(chapter) {
    const record = records.get(chapter);
    assert.ok(record, `缺少章节 ${chapter} 测试规则`);
    await filter(chapter, record.volume_id, 1);
    const button = page.getByRole("button", {
      name: `第 ${chapter} 章`,
      exact: true
    });
    await button.click();
    await page.getByRole("form", { name: "编辑章节安排" }).waitFor();
    return record;
  }
  function patchCount() {
    return writes.filter((write) => write.method === "PATCH").length;
  }
  /** @param {number} revision */
  async function waitRevision(revision) {
    await page.waitForFunction(
      (expected) =>
        document
          .querySelector('section[aria-label="当前章节安排"]')
          ?.textContent?.includes(`版本 ${expected}`),
      revision
    );
  }

  const matched = await selectChapter(3);
  let edit = page.getByRole("form", { name: "编辑章节安排" });
  await edit.getByLabel("本章细纲").fill("断线后匹配的细纲");
  assert.equal(await edit.getByLabel("想怎么讲？").isVisible(), false);
  await edit.getByText("更多设置（可选）").click();
  assert.doesNotMatch(await edit.innerText(), /JSON|writing_constraints|author_intents|hook_design/u);
  assert.match(await edit.innerText(), /保留浏览器意图/u);
  assert.equal(await edit.getByLabel("结尾想留下什么？").inputValue(), "测试钩子");
  await edit.getByLabel("想怎么讲？").fill("写出人物的迟疑。");
  await edit.getByLabel("结尾想留下什么？").fill("新结尾");
  patchFault = { id: matched.id, kind: "matched" };
  let before = patchCount();
  await edit.getByRole("button", { name: "保存", exact: true }).click();
  await waitRevision(2);
  assert.equal(patchCount(), before + 1, "匹配对账不得自动重发 PATCH");
  const matchedCurrent = (await list(3, matched.volume_id))[0];
  assert.ok(matchedCurrent);
  assert.equal(matchedCurrent.detailed_outline, "断线后匹配的细纲");
  assert.deepEqual(matchedCurrent.writing_constraints, {
    pov: "second",
    nested: { keep: true },
    author_note: "写出人物的迟疑。"
  });
  assert.deepEqual(matchedCurrent.hook_design, { ending: "新结尾", author_intents: [intent] });

  const unchanged = await selectChapter(4);
  edit = page.getByRole("form", { name: "编辑章节安排" });
  await edit.getByLabel("本章细纲").fill("明确确认后重做");
  patchFault = { id: unchanged.id, kind: "unchanged" };
  before = patchCount();
  await edit.getByRole("button", { name: "保存", exact: true }).click();
  await page.getByText("还不能确定这次修改是否已保存。请先查看已保存的内容。").waitFor();
  assert.equal(patchCount(), before + 1);
  const unchangedCurrent = (await list(4, unchanged.volume_id))[0];
  assert.ok(unchangedCurrent);
  assert.equal(unchangedCurrent.revision, 1);
  await page.getByRole("button", { name: "确认后再次保存" }).click();
  await waitRevision(2);
  assert.equal(patchCount(), before + 2, "只有用户明确确认后才允许再次 PATCH");

  const diverged = await selectChapter(5);
  edit = page.getByRole("form", { name: "编辑章节安排" });
  await edit.getByLabel("本章细纲").fill("我的未确认修改");
  patchFault = { id: diverged.id, kind: "diverged" };
  before = patchCount();
  await edit.getByRole("button", { name: "保存", exact: true }).click();
  let dialog = page.getByRole("dialog", { name: "这份安排有两个版本" });
  await dialog.waitFor();
  assert.match(await dialog.innerText(), /我的未确认修改/u);
  assert.match(await dialog.innerText(), /其他操作的版本/u);
  assert.equal(patchCount(), before + 1);
  await dialog.getByRole("button", { name: "打开最新版本" }).click();
  assert.equal(patchCount(), before + 1, "加载 current 不得写入");
  edit = page.getByRole("form", { name: "编辑章节安排" });
  assert.equal(await edit.getByLabel("本章细纲").inputValue(), "其他操作的版本");
  await edit.getByLabel("本章细纲").fill("手工处理分叉");
  await edit.getByRole("button", { name: "保存", exact: true }).click();
  await waitRevision(4);
  assert.equal(patchCount(), before + 2);
  const divergedRetry = writes.filter((write) => write.method === "PATCH").at(-1);
  assert.ok(divergedRetry);
  assert.equal(divergedRetry.body["revision"], 3);

  const stale = await selectChapter(6);
  edit = page.getByRole("form", { name: "编辑章节安排" });
  await edit.getByLabel("本章细纲").fill("旧版本本地输入");
  await patchFromOutside(stale.id, 1, { detailed_outline: "远端已更新" });
  before = patchCount();
  const conflictResponse = page.waitForResponse(
    (response) => response.request().method() === "PATCH" && response.url().endsWith(`/rules/${stale.id}`)
  );
  await edit.getByRole("button", { name: "保存", exact: true }).click();
  assert.equal((await conflictResponse).status(), 409);
  dialog = page.getByRole("dialog", { name: "这份安排有两个版本" });
  await dialog.waitFor();
  assert.match(await dialog.innerText(), /旧版本本地输入/u);
  assert.match(await dialog.innerText(), /远端已更新/u);
  assert.equal(patchCount(), before + 1);
  await dialog.getByRole("button", { name: "打开最新版本" }).click();
  assert.equal(patchCount(), before + 1);
  edit = page.getByRole("form", { name: "编辑章节安排" });
  assert.equal(await edit.getByLabel("本章细纲").inputValue(), "远端已更新");
  await edit.getByLabel("本章细纲").fill("手工重做后的版本");
  await edit.getByRole("button", { name: "保存", exact: true }).click();
  await waitRevision(3);
  assert.equal(patchCount(), before + 2);
  const staleRetry = writes.filter((write) => write.method === "PATCH").at(-1);
  assert.ok(staleRetry);
  assert.equal(staleRetry.body["revision"], 2);
  assert.ok(writes.filter((write) => write.method === "PATCH").every((write) => write.key === null));

  const desktop = await page.evaluate(() => ({
    width: window.innerWidth,
    document: document.documentElement.scrollWidth
  }));
  assert.ok(desktop.document <= desktop.width);
  await page.screenshot({ path: join(artifacts, "desktop.png") });
  const mobile = await context.newPage();
  mobile.on("pageerror", (error) => pageErrors.push(error.message));
  await mobile.setViewportSize({ width: 390, height: 900 });
  await mobile.goto(`${base}/projects/${project}/rules`);
  await mobile.getByRole("heading", { name: "章节安排", exact: true }).waitFor();
  await mobile.getByRole("button", { name: /第 1 章/u }).click();
  const visibleEdit = mobile.getByRole("form", { name: "编辑章节安排" });
  await visibleEdit.waitFor();
  const field = visibleEdit.getByLabel("本章细纲");
  assert.ok(
    await field.evaluate((node) => {
      const rect = node.getBoundingClientRect();
      return rect.top >= 0 && rect.bottom <= innerHeight && document.activeElement === node;
    }),
    "点第一章后，编辑区不应留在二十条规则下方的屏幕外"
  );
  await mobile.screenshot({ path: join(artifacts, "selected.png") });
  const narrow = await mobile.evaluate(() => ({
    width: window.innerWidth,
    document: document.documentElement.scrollWidth
  }));
  assert.ok(narrow.document <= narrow.width, "390px 页面不得横向溢出");
  await mobile.screenshot({ path: join(artifacts, "mobile.png"), fullPage: true });
  await mobile.close();

  await page.goto(`${base}/projects/${otherProject}/rules`);
  await page.getByText("没有找到章节安排").waitFor();
  assert.equal(await page.getByRole("form", { name: "编辑章节安排" }).count(), 0);
  await page.goto(`${base}/projects/${newId()}/rules`);
  await page.getByText("找不到这本书").waitFor();
  const anonymous = await browser.newContext();
  const anonymousPage = await anonymous.newPage();
  await anonymousPage.goto(`${base}/projects/${project}/rules`);
  await anonymousPage.getByLabel("邮箱").waitFor();
  await anonymous.close();

  console.log(
    JSON.stringify(
      {
        createdSameKey: true,
        defaultVolume: first.volume_id,
        explicitVolume: secondVolume,
        seededRules: records.size,
        filterModes: 4,
        patchUnknown: ["matched", "unchanged", "diverged"],
        stale409: true,
        writes: writes.length,
        desktop,
        mobile: narrow,
        pageErrors,
        artifacts
      },
      null,
      2
    )
  );
  assert.deepEqual(pageErrors, []);
  await context.close();
} finally {
  await browser.close();
}
