/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：核验历史书目只读或撤回、旧请求停发，与本人单书确认相互独立。
 */

import assert from "node:assert/strict";
import { CliCatalogGrantSchema, createUuidV7 } from "@narrative-maestro/shared";
import type { APIRequestContext, Page } from "playwright-core";
import { z } from "zod";
import { button } from "./chapter-fixture.ts";
import { open } from "./cli-browser.ts";

const catalog = "/api/v1/cli-catalog-grants";
const pageSchema = z.object({
  data: z.array(CliCatalogGrantSchema),
  page: z.object({ next_cursor: z.string().nullable() })
});

export async function catalogPage(request: APIRequestContext, cursor?: string) {
  const params = { limit: 1, ...(cursor && { cursor }) };
  const response = await request.get(catalog, { params, maxRedirects: 0 });
  assert.equal(response.status(), 200);
  return pageSchema.parse(await response.json());
}

export async function rejectCatalog(
  request: APIRequestContext,
  code: string,
  books: string[],
  session?: string
) {
  const before = await catalogPage(request);
  const { data } = z
    .object({ data: z.object({ csrf_token: z.string().min(1) }) })
    .parse(await (await request.get("/api/auth/csrf")).json());
  const headers = {
    "X-CSRF-Token": data.csrf_token,
    "Idempotency-Key": "cli.catalog.authorize:" + createUuidV7()
  };
  // 同一退役请求及其原键重放都必须被业务明确拒绝，不能把缺登录或 CSRF 当成通过。
  for (let i = 0; i < 2; i++) {
    const denied = await request.post(catalog, {
      headers,
      data: { pair_code: code, project_ids: books, ...(session && { session_id: session }) },
      maxRedirects: 0
    });
    assert.equal(denied.status(), 403);
    assert.equal(denied.headers()["cache-control"], "no-store");
    z.object({ error_code: z.literal("cli.scope_denied") }).parse(await denied.json());
  }
  assert.deepEqual(await catalogPage(request), before);
}

export async function historyDialog(page: Page) {
  assert.equal(await button(page, "允许查找书名").count(), 0);
  const [read] = await Promise.all([
    page.waitForResponse((r) => r.request().method() === "GET" && new URL(r.url()).pathname === catalog),
    button(page, "历史书目许可").click()
  ]);
  assert.equal(read.status(), 200);
  assert.equal(read.request().headers()["x-maestro-version"], "3");
  const dialog = page.getByRole("dialog", { name: "历史书目许可", exact: true });
  await dialog.getByText(/书目许可已停用/u).waitFor();
  await dialog.getByRole("button", { name: "关闭", disabled: false }).waitFor();
  assert.equal(await dialog.getByRole("alert").count(), 0);
  assert.equal(await dialog.locator("input,textarea,form").count(), 0);
  assert.equal(await dialog.getByRole("button", { name: /新增书目许可|核对书目|确认允许查找/u }).count(), 0);
  return dialog;
}

export async function previewSingle(page: Page, code: string, question: string) {
  const dialog = await open(page);
  const add = button(page, "新增授权");
  const field = dialog.getByLabel("作品分享码");
  await field.or(add).first().waitFor();
  if (await add.isVisible()) await add.click();
  await field.fill(code).catch(() => {
    throw new Error("无法填写临时作品分享码");
  });
  await dialog.getByLabel("想请助手做什么").fill(question);
  const legacy = dialog.getByRole("checkbox", { name: "使用旧版本机前台", exact: true });
  assert.equal(await legacy.isChecked(), false);
  await legacy.check();
  await button(page, "核对授权").click();
  await dialog.getByText(/旧版本机前台无法核对设备与助手/u).waitFor();
  await dialog.getByText("未分享书稿或旧对话。", { exact: true }).waitFor();
  await dialog.getByText(/旧版授权按原登录期限限制/u).waitFor();
  assert.ok(!(await dialog.innerText()).includes(code), "预览页不应显示完整作品分享码");
  return dialog;
}
