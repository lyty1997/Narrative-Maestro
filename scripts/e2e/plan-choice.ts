/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在受管的两种视口中核实作者选择不同卷的同号计划，重开查回关联和原件。
 */

import assert from "node:assert/strict";
import postgres from "postgres";
import type { Page } from "playwright-core";
import {
  createUuidV7,
  ChapterResourceSchema,
  RulePatchRequestSchema,
  ChapterPlanSchema,
  PlanVersionSchema,
  RuleResourceSchema,
  MaterialEntrySchema
} from "@narrative-maestro/shared";
import { z } from "zod";
import { type ChapterFixture, type chapterEnvironment, button, capture } from "./chapter-fixture.ts";

export async function addLowerVolume(env: ReturnType<typeof chapterEnvironment>, p: string): Promise<string> {
  const v = createUuidV7();
  // 只有受管样书允许预置第二卷。业务验收连接仍为只读，在同一 SQL 中同时确认库、角色和所有权标记。
  const address = new URL(env.database);
  assert.match(address.pathname, /^\/nm_test_[a-f0-9]{24}$/u);
  const seed = postgres(env.database, {
    max: 1,
    connect_timeout: 5,
    connection: { statement_timeout: 5000 }
  });
  try {
    const rows = await seed`INSERT INTO volumes(id,tenant_id,project_id,volume_number,title,chapter_range)
      SELECT ${v},p.tenant_id,p.id,2,'下卷','[1,10)' FROM projects p JOIN pg_database db ON db.datname=current_database()
      WHERE p.id=${p} AND current_database()=${address.pathname.slice(1)} AND current_user=${address.username}
        AND shobj_description(db.oid,'pg_database')=${env.marker} RETURNING id`;
    assert.equal(rows.length, 1);
  } finally {
    await seed.end({ timeout: 3 });
  }
  return v;
}

export async function checkPlanChoice(
  page: Page,
  fixture: ChapterFixture,
  env: ReturnType<typeof chapterEnvironment>,
  shots: string
): Promise<void> {
  console.log("同号跨卷，作者明确确认关联并重新打开");
  const { rule, chapter } = fixture;
  const p = chapter.project_id;
  const v = await addLowerVolume(env, p);
  const route = "/projects/" + p + "/rules";
  const csrf = z
    .object({ data: z.object({ csrf_token: z.string() }) })
    .parse(await (await page.request.get("/api/auth/csrf")).json());
  const targetResponse = await page.request.post("/api/v1/projects/" + p + "/chapters", {
    headers: { "X-CSRF-Token": csrf.data.csrf_token, "Idempotency-Key": "chapter.create:" + createUuidV7() },
    data: { chapter_number: 18, volume_id: rule.volume_id, title: "桥上来信" }
  });
  assert.equal(targetResponse.status(), 201);
  const target = z.object({ data: ChapterResourceSchema }).parse(await targetResponse.json()).data;
  const other = await page.request.post("/api/v1" + route, {
    headers: { "X-CSRF-Token": csrf.data.csrf_token, "Idempotency-Key": "rule.create:" + createUuidV7() },
    data: { chapter_number: 1, volume_id: v, detailed_outline: "入冬后，第二封信漂到了下游。" }
  });
  assert.equal(other.status(), 201);
  const next = z.object({ data: RuleResourceSchema }).parse(await other.json()).data;
  const requests: string[] = [];
  page.on("request", (r) => {
    if (r.method() === "POST" && r.url().endsWith("/confirmations")) requests.push(r.url());
  });
  await page.goto(route);
  const list = page.getByRole("region", { name: "章节安排列表" });
  const pick = async (text: string): Promise<void> => {
    await list.getByRole("button", { name: "第 1 章" }).filter({ hasText: text }).click();
    await button(page, "查看或关联章节").click();
  };
  await page.getByRole("form", { name: "筛选章节安排" }).locator("summary").click();
  const filters = page.getByRole("form", { name: "筛选章节安排" });
  await filters.getByLabel("章节号").fill("1");
  await button(page, "应用筛选").click();
  await list.getByText(next.detailed_outline, { exact: true }).waitFor();
  assert.equal(await list.getByRole("button", { name: "第 1 章" }).count(), 2);
  await pick(rule.detailed_outline);
  const select = page.getByRole("combobox", { name: "这份安排属于哪一章？" });
  await select.waitFor();
  assert.equal(await select.inputValue(), "");
  assert.ok(await button(page, "确认关联").isDisabled());
  await select.selectOption({ value: target.id });
  await page.getByText(/版安排将跟随/u).waitFor();
  assert.deepEqual(requests, []);
  const region = page.getByRole("region", { name: "当前章节安排" });
  await capture(shots, "plan-choice", region);
  const [saved] = await Promise.all([
    page.waitForResponse((r) => r.url().endsWith("/confirmations")),
    button(page, "确认关联").click()
  ]);
  assert.equal(saved.status(), 201);
  const result = z.object({ data: PlanVersionSchema }).parse(await saved.json()).data;
  assert.equal(result.material_id, rule.id);
  assert.equal(result.chapter_id, target.id);
  assert.equal(result.revision, rule.revision);
  await region.getByText(/已关联目录/u).waitFor();
  // 两张安排都新增普通留稿。第一张仍须找到稍早的确认，第二张不能凭留稿被关联。
  for (const selected of [rule, next]) {
    const versions = "/api/v1/projects/" + p + "/materials/chapter_plan/" + selected.id + "/versions";
    const kept = await page.request.post(versions, {
      headers: {
        "X-CSRF-Token": csrf.data.csrf_token,
        "Idempotency-Key": "material.version.create:" + createUuidV7()
      },
      data: { revision: selected.revision, name: "关联复核" }
    });
    assert.equal(kept.status(), 201);
    const entries = z
      .object({ data: z.array(MaterialEntrySchema) })
      .parse(await (await page.request.get(versions)).json()).data;
    assert.equal(entries[0]?.operation, "manual");
    assert.equal(
      entries.find((item) => item.operation === "link")?.id,
      selected === rule ? result.id : undefined
    );
  }
  console.log("普通留稿不遮住旧确认，不为同号安排新增关联");
  await page.reload();
  await pick(rule.detailed_outline);
  await region.getByText(/已关联目录/u).waitFor();
  await region.getByText(/关联时的第/u).click();
  await region.getByText(rule.detailed_outline, { exact: true }).first().waitFor();
  await capture(shots, "linked", region);
  await pick(next.detailed_outline);
  await select.waitFor();
  assert.equal(await select.inputValue(), "");
  assert.equal(requests.length, 1);
  console.log("第 1 章的安排关联到第 18 章，只有新目标能从侧栏编辑它");
  const editor = "/projects/" + p + "/chapters/";
  await page.goto(editor + target.id);
  await button(page, "生成章节").waitFor();
  await button(page, "开始写作").click();
  await button(page, "本章创作意图").click();
  const sidebar = page.getByRole("complementary", { name: "创作意图侧栏" });
  await button(page, "添加意图").click();
  await sidebar.getByRole("textbox", { name: "第 1 条简述" }).fill("在桥上拆开来信。");
  const [patch] = await Promise.all([
    page.waitForResponse((r) => r.request().method() === "PATCH" && r.url().endsWith("/rules/" + rule.id)),
    button(page, "保存意图").click()
  ]);
  assert.ok(patch.ok());
  assert.equal(RulePatchRequestSchema.parse(patch.request().postDataJSON()).chapter_id, target.id);
  await sidebar.getByText(/意图已更新/u).waitFor();
  const read = async (id: string) => {
    const res = await page.request.get("/api/v1/chapters/" + id + "/plan");
    assert.equal(res.status(), 200);
    return z.object({ data: ChapterPlanSchema }).parse(await res.json()).data;
  };
  const updated = await read(target.id);
  assert.equal(updated.match, "confirmed");
  assert.equal(updated.rule.id, rule.id);
  assert.equal(updated.rule.revision, rule.revision + 1);
  assert.equal((await read(chapter.id)).rule, null);
  await capture(shots, "intent-linked", sidebar);
  await page.goto(editor + chapter.id);
  await button(page, "编辑章节正文").click();
  await button(page, "本章创作意图").click();
  await sidebar.getByText(/可以直接写正文/u).waitFor();
  assert.equal(await button(page, "保存意图").count(), 0);
  await capture(shots, "intent-moved", sidebar);
}
