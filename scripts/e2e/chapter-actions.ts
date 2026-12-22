/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在同一章节工作台核实作者看到的报告、保存依据和两个页面的显式交接。
 */

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import type { Page, Locator, Request } from "playwright-core";
import {
  ChapterGenerateRequestSchema,
  ChapterPublishRequestSchema,
  DraftPatchRequestSchema,
  ReviewDecisionCreateRequestSchema,
  WRITER_SSE_FRAMING_LIMITS,
  WriterSseChunkSchema,
  type ChapterResource,
  type WriterSseChunk
} from "@narrative-maestro/shared";
import { parseSse } from "../../apps/web/src/api/sse.ts";
import { button, capture, type ChapterFixture, type observe } from "./chapter-fixture.ts";
import { captureWriter } from "./writer-capture.ts";

type Traffic = ReturnType<typeof observe>;
const editor = (page: Page) => page.getByRole("region", { name: "作者编辑", exact: true });
const reviewer = (page: Page) => page.getByRole("region", { name: "章节审核" });
const source = (page: Page) => editor(page).getByRole("textbox", { name: "正文与格式标记" });
const prepare = "准备审核决定";
const submit = "提交决定 · 确认通过";

async function edit(page: Page): Promise<void> {
  await button(page, "编辑章节正文").click();
  await expectWritingArea(page);
}

async function expectWritingArea(page: Page): Promise<void> {
  const field = editor(page).locator('[contenteditable="true"]');
  await field.waitFor();
  assert.ok(
    await field.evaluate((element) => {
      const rect = element.getBoundingClientRect();
      return !element.closest("[inert]") && rect.top >= 0 && rect.top + 48 <= innerHeight;
    }),
    "点编辑后应立即看见可输入的正文"
  );
  assert.doesNotMatch(await editor(page).innerText(), /Git [0-9a-f]{40}/u);
  const tools = editor(page).getByRole("group", { name: "正文格式" });
  const more = tools.locator("summary");
  const code = tools.getByRole("button", { name: "代码块", exact: true });
  assert.equal(await code.isVisible(), false);
  await more.click();
  await code.waitFor();
  await more.click();
  await code.waitFor({ state: "hidden" });
}

function payload(request: Request | undefined): unknown {
  assert.ok(request);
  return request.postDataJSON();
}

export async function expectReview(page: Page, fixture: ChapterFixture): Promise<ChapterResource> {
  await button(page, prepare).waitFor({ timeout: 45_000 });
  const row = await fixture.read();
  assert.equal(row.status, "USER_REVIEW");
  assert.ok(row.git_ref && row.latest_review);
  assert.equal(row.latest_review.reviewed_git_ref, row.git_ref);
  assert.equal(row.latest_review.reviewed_rule_id, fixture.rule.id);
  assert.equal(row.latest_review.reviewed_rule_revision, fixture.rule.revision);
  const panel = reviewer(page);
  await panel.getByText(/审核结论 · /u).waitFor();
  const basis = panel.getByText("查看审核版本和编号", { exact: true });
  const reportId = panel.getByText(row.latest_review.id, { exact: true });
  await reportId.waitFor({ state: "attached" });
  assert.equal(await reportId.isVisible(), false, "报告默认先呈现审核意见");
  assert.ok(!(await panel.innerText()).includes(row.git_ref), "正文前不应默认展示长版本号");
  await basis.click();
  await reportId.waitFor();
  assert.ok((await panel.innerText()).includes(row.git_ref));
  await basis.click();
  await reportId.waitFor({ state: "hidden" });
  const original = panel.getByRole("region", { name: "当前已保存正文" });
  assert.ok((await original.textContent()) === row.content_markdown, "报告下方须为匹配的完整正文");
  assert.equal(await page.getByRole("button", { name: /开始审核/u }).count(), 0);
  assert.equal(await button(page, "确认通过").count(), 0);
  return row;
}

// 页面在断流时仍可回读正式版。单看最终页面会漏报流被截断、重排或错配。
async function writerStream(request: Request, bytes: Buffer, chapterId: string): Promise<string> {
  const body = new Response(Uint8Array.from(bytes)).body;
  assert.ok(body);
  const chunks: WriterSseChunk[] = [];
  for await (const chunk of parseSse(body, WriterSseChunkSchema, { limits: WRITER_SSE_FRAMING_LIMITS })) {
    assert.equal(chunk.sequence, chunks.length + 1, "SSE 序号不连续");
    assert.equal(chunk.trace_id, request.headers()["x-trace-id"], "SSE 来自其它请求");
    assert.notEqual(chunk.type, "error", "Writer Agent 返回流内错误");
    assert.notEqual(chunks.at(-1)?.type, "done", "SSE 终帧后仍有事件");
    chunks.push(chunk);
  }
  const last = chunks.at(-1);
  assert.ok(last?.type === "done" && last.payload.completion_status === "succeeded", "SSE 缺少成功终帧");
  assert.ok(chunks.every((chunk) => chunk.task_id === last.task_id && chunk.request_id === last.request_id));
  assert.equal(last.payload.chapter_id, chapterId);
  const usage = chunks.filter((chunk) => chunk.type === "usage");
  assert.equal(usage.length, 1, "模拟 Writer 应只有一次用量");
  assert.deepEqual(
    last.payload.usage_event_ids,
    usage.map((chunk) => chunk.payload.usage_event_id)
  );
  assert.ok(last.payload.git_ref && chunks.some((chunk) => chunk.type === "content"));
  console.log("Writer SSE 完整，等待 Reviewer 自动审核并核对页面报告");
  return last.payload.git_ref;
}

export async function generate(
  page: Page,
  fixture: ChapterFixture,
  traffic: Traffic
): Promise<ChapterResource> {
  const { chapter, rule } = fixture;
  const start = traffic.reads.length;
  const startButton = button(page, "生成章节");
  await startButton.waitFor();
  const firstScreen = await startButton.evaluate((node) => {
    const rect = node.getBoundingClientRect();
    return rect.bottom + window.scrollY <= window.innerHeight && rect.right <= window.innerWidth;
  });
  assert.ok(firstScreen, "生成章节应位于首屏，无需滚过章节编号");
  assert.ok(!(await page.locator("main").innerText()).includes(chapter.id));
  const { request, bytes } = await captureWriter(page, fixture.url + "/generate", () => startButton.click());
  const ref = await writerStream(request, bytes, chapter.id);
  const first = await expectReview(page, fixture);
  assert.equal(first.git_ref, ref, "自动审核所用的正式版必须与 SSE 成功终帧一致");
  traffic.check(["generate"]);
  assert.equal(first.revision, chapter.revision + 4);
  assert.equal(first.draft_revision, chapter.draft_revision);
  const sent = ChapterGenerateRequestSchema.parse(payload(traffic.writes[0]));
  assert.equal(sent.chapter_revision, chapter.revision);
  assert.equal(sent.rule_id, rule.id);
  assert.equal(sent.rule_revision, rule.revision);
  assert.ok(first.content_markdown?.includes("主人公停在门前"));
  traffic.expectRead(page, start, "content");
  return first;
}

// 不输入时仍由作者显式选择重新送审。确认框与实际强制同步必须是同一份原文。
export async function publish(
  page: Page,
  fixture: ChapterFixture,
  traffic: Traffic,
  before: ChapterResource,
  change?: string
): Promise<ChapterResource> {
  const start = traffic.writes.length;
  await edit(page);
  if (change !== undefined) {
    await button(page, "显示格式标记").click();
    await source(page).fill(change);
  }
  await button(page, "保存版本").click();
  const dialog = page.getByRole("dialog", { name: "保存版本" });
  const on = dialog.getByRole("checkbox", { name: "保存后重新提交审核" });
  const resubmit = change === undefined;
  await on.waitFor();
  assert.ok(before.git_ref && !(await dialog.innerText()).includes(before.git_ref));
  const details = dialog.getByText("查看本次保存的版本", { exact: true });
  await details.click();
  assert.ok(!(await dialog.innerText()).includes(before.git_ref));
  assert.match(await dialog.innerText(), /章节第 \d+ 版 · 草稿第 \d+ 版 · 本章安排第 \d+ 版/u);
  await details.click();
  const remark = dialog.getByRole("textbox", { name: "版本备注（可选）" });
  assert.equal(await remark.isVisible(), false);
  const optional = dialog.getByText("填写版本备注（可选）", { exact: true });
  await optional.click();
  assert.equal(await remark.inputValue(), "");
  assert.equal(await remark.getAttribute("placeholder"), "留空使用默认备注");
  await optional.click();
  assert.ok(await on.isEnabled());
  await on.setChecked(resubmit);
  const text = change ?? before.content_markdown;
  await dialog.getByText("查看待保存的正文", { exact: true }).click();
  assert.ok((await dialog.locator("pre").textContent()) === text, "保存预览发生改写");
  await button(page, "确认保存").click();
  await editor(page)
    .getByText(/已保存版本/u)
    .first()
    .waitFor();
  const after = resubmit ? await expectReview(page, fixture) : await stale(page, fixture);
  const writes = traffic.writes.slice(start);
  assert.equal(writes.length, 2);
  const patch = DraftPatchRequestSchema.parse(payload(writes[0]));
  assert.ok(patch.draft_content_temp === text && after.content_markdown === text, "草稿或正式版内容偏离预览");
  assert.equal(patch.adopt_current_base, undefined);
  assert.equal(patch.base_git_ref, before.git_ref);
  assert.equal(patch.chapter_revision, before.revision);
  assert.equal(patch.draft_revision, before.draft_revision);
  const saved = ChapterPublishRequestSchema.parse(payload(writes[1]));
  assert.equal(saved.chapter_revision, before.revision);
  assert.equal(saved.base_git_ref, before.git_ref);
  assert.equal(saved.draft_revision, before.draft_revision + 1);
  assert.equal(saved.submit_for_review, resubmit);
  assert.equal(after.draft_revision, saved.draft_revision + 1);
  assert.equal(after.revision, before.revision + (resubmit ? 2 : 1));
  assert.equal(after.has_unpublished_draft, false);
  const cleared = await fixture.draft();
  assert.equal(cleared.has_unpublished_draft, false);
  assert.equal(cleared.draft_revision, after.draft_revision);
  if (saved.submit_for_review) {
    assert.equal(saved.review_rule_id, fixture.rule.id);
    assert.equal(saved.review_rule_revision, fixture.rule.revision);
    assert.equal(after.git_ref, before.git_ref);
    assert.notEqual(after.latest_review?.id, before.latest_review?.id);
  } else {
    assert.notEqual(after.git_ref, before.git_ref);
    assert.deepEqual(after.latest_review, before.latest_review);
  }
  return after;
}

async function checkExport(page: Page, name: string, content: string): Promise<void> {
  const [download] = await Promise.all([page.waitForEvent("download"), button(page, name).click()]);
  try {
    if (name === "导出差异") assert.equal(download.suggestedFilename(), "正文变化.txt");
    assert.equal(await readFile(await download.path(), "utf8"), content);
  } finally {
    await download.delete();
  }
}

export async function checkHistory(
  page: Page,
  first: ChapterResource,
  current: ChapterResource,
  checkLocalOnly: () => void
): Promise<{ base: string; head: string } | undefined> {
  assert.ok(first.git_ref && current.git_ref);
  await button(page, "查看版本历史").click();
  const list = page.getByRole("list", { name: "版本列表" });
  await list.waitFor();
  const row = list.getByRole("listitem").filter({ has: page.getByText(first.git_ref, { exact: true }) });
  const summary = row.getByText("版本详情", { exact: true });
  await summary.waitFor();
  assert.doesNotMatch(await list.innerText(), /NM-Task-Id|NM-Content-SHA256|Manual edit at|[0-9a-f]{40}/u);
  await summary.click();
  const record = await row.innerText();
  assert.ok(record.includes(first.git_ref) && record.includes("复制原始记录"));
  assert.doesNotMatch(record, /NM-Task-Id|NM-Content-SHA256|Manual edit at|\[writer\]/u);
  assert.equal(await row.getByRole("button", { name: /查看正文.*[a-f0-9]{40}/u }).count(), 0);
  await summary.click();
  await row.getByRole("button", { name: /查看正文/u }).click();
  const history = page.getByRole("region", { name: "历史正文" });
  await history.waitFor();
  assert.equal(await history.locator("pre").textContent(), first.content_markdown);
  if (first.git_ref !== current.git_ref) {
    await page.getByRole("combobox", { name: "起点版本" }).selectOption(first.git_ref);
    await page.getByRole("combobox", { name: "终点版本" }).selectOption(current.git_ref);
    checkLocalOnly();
    await button(page, "查看差异").click();
    const diff = page.getByRole("region", { name: "历史版本差异" });
    await diff.getByText("查看对比的版本编号", { exact: true }).click();
    assert.equal(await diff.locator("code").textContent(), first.git_ref + " → " + current.git_ref);
    const visible = await diff.locator("pre").textContent();
    assert.ok(visible);
    assert.match(visible, /钟声惊动了旅人/u);
    assert.doesNotMatch(visible, /[0-9a-f]{40}|^@@ /mu);
    await checkExport(page, "导出差异", visible);
    await button(page, "查看原始差异").click();
    const original = await diff.locator("pre").textContent();
    assert.ok(original);
    assert.ok(original.includes("--- " + first.git_ref) && original.includes("+++ " + current.git_ref));
    await checkExport(page, "导出原始差异", first.git_ref + " → " + current.git_ref + "\n" + original);
  }
  await button(page, "收起版本历史").click();
  return first.git_ref === current.git_ref ? undefined : { base: first.git_ref, head: current.git_ref };
}

async function stale(page: Page, fixture: ChapterFixture): Promise<ChapterResource> {
  await reviewer(page)
    .getByText(/这份报告对应旧版/u)
    .waitFor();
  assert.equal(await button(page, prepare).count(), 0);
  const row = await fixture.read();
  assert.equal(row.status, "USER_REVIEW");
  assert.notEqual(row.git_ref, row.latest_review?.reviewed_git_ref);
  return row;
}

export async function approve(
  page: Page,
  traffic: Traffic,
  before: ChapterResource,
  shots: string
): Promise<void> {
  const retained = before.has_unpublished_draft;
  const confirmation = retained ? "通过并保留草稿" : submit;
  const count = traffic.writes.length;
  const start = traffic.reads.length;
  await button(page, retained ? "接手并重新核对" : prepare).click();
  await button(page, "确认通过").waitFor();
  traffic.expectRead(page, start, "metadata");
  traffic.expectRead(page, start, "content");
  if (retained) traffic.expectRead(page, start, "draft");
  assert.equal(await reviewer(page).locator('[aria-pressed="false"]').count(), 3);
  assert.equal(await button(page, confirmation).count(), 0);
  await button(page, "确认通过").click();
  await button(page, confirmation).waitFor();
  assert.ok(
    await button(page, confirmation).evaluate((node) => {
      const rect = node.getBoundingClientRect();
      return rect.top >= 0 && rect.bottom <= window.innerHeight;
    }),
    "选择后应能看见真正提交决定的按钮"
  );
  await capture(shots, "approve", reviewer(page));
  assert.equal(traffic.writes.length, count);
  const refresh = traffic.reads.length;
  await button(page, confirmation).click();
  await page
    .getByText(
      /正式版已通过。|本章已退回修改。|本章已暂停自动生成，你仍可以自己写。|决定已提交。本章又有了变化/u
    )
    .waitFor();
  assert.equal(traffic.writes.length, count + 1);
  assert.ok(traffic.writes.at(-1)?.frame().page() === page, "决定必须由本次明确确认的页面发送");
  traffic.expectRead(page, refresh, "metadata");
  traffic.expectRead(page, refresh, "content");
  assert.deepEqual(ReviewDecisionCreateRequestSchema.parse(payload(traffic.writes.at(-1))), {
    chapter_revision: before.revision,
    review_report_id: before.latest_review?.id,
    decision: "APPROVED"
  });
}

export async function keepWorkingDraft(
  page: Page,
  fixture: ChapterFixture,
  traffic: Traffic,
  shots: string
): Promise<Page> {
  const text = "渡口又亮起一盏灯。𠮷\n";
  await edit(page);
  await button(page, "显示格式标记").click();
  await source(page).fill(text);
  await editor(page)
    .getByText(/草稿已保存到作品/u)
    .waitFor();
  await button(page, "退出编辑").click();
  await button(page, "保留草稿稍后再编").click();
  const frozen = await fixture.draft();
  assert.ok(frozen.has_unpublished_draft && frozen.draft_content_temp === text);
  assert.equal(frozen.draft_revision, 4);
  assert.equal(frozen.draft_base_chapter_revision, 7);
  const other = await page.context().newPage();
  await other.goto(page.url());
  const current = await expectReview(other, fixture);
  assert.equal(current.git_ref, frozen.draft_base_git_ref);
  await button(page, "对比正式版与工作稿").click();
  const diff = reviewer(page).getByRole("region", { name: "本地逐行对比" });
  await diff.waitFor();
  const [left, right] = await diff.locator("pre").allTextContents();
  assert.ok(left === current.content_markdown && right === text, "逐行对比两侧的原文或方向有误");
  await capture(shots, "comparison", diff);
  await button(page, "返回审核").click();
  await button(page, prepare).click();
  await button(page, "确认通过").click();
  await button(page, "取消决定").click();
  await button(page, prepare).click();
  await button(page, "修改章节").click();
  await reviewer(page)
    .getByText(/工作稿会保留，继续编辑时可以查看变化/u)
    .waitFor();
  await button(other, prepare).click();
  await button(other, "接手并重新核对").waitFor();
  assert.equal(await reviewer(other).locator("[aria-pressed]").count(), 0);
  traffic.check(["generate", "draft", "publish", "draft"]);
  await button(page, "取消决定").click();
  return other;
}

export async function verifyAdoption(page: Page, fixture: ChapterFixture, traffic: Traffic): Promise<void> {
  const before = await fixture.draft();
  assert.ok(before.has_unpublished_draft);
  await button(page, "继续编辑").click();
  const conflict: Locator = page.getByRole("dialog", { name: "比较冲突正文" });
  await conflict.getByRole("combobox", { name: "选择要保留的正文" }).selectOption("l2");
  await button(page, "基于当前版本继续编辑").click();
  await button(page, "确认采用这份正文").waitFor();
  const sent = traffic.writes.length;
  await button(page, "确认采用这份正文").click();
  await expectWritingArea(page);
  const adopted = DraftPatchRequestSchema.parse(payload(traffic.writes[sent]));
  assert.equal(adopted.adopt_current_base, true);
  assert.equal(adopted.draft_revision, 4);
  assert.equal(adopted.chapter_revision, 8);
  assert.equal(adopted.base_git_ref, before.draft_base_git_ref);
  assert.ok(adopted.draft_content_temp === before.draft_content_temp);
  const after = await fixture.draft();
  assert.equal(after.draft_base_chapter_revision, 8);
  assert.equal(after.draft_base_git_ref, before.draft_base_git_ref);
  assert.equal(after.draft_revision, 5);
  assert.ok(after.draft_content_temp === before.draft_content_temp);
  await button(page, "显示格式标记").click();
  await source(page).fill(before.draft_content_temp + "再写一句。");
  await editor(page)
    .getByText(/草稿已保存到作品/u)
    .waitFor();
  const next = DraftPatchRequestSchema.parse(payload(traffic.writes[sent + 1]));
  assert.equal(next.adopt_current_base, undefined);
  assert.equal(next.draft_revision, 5);
  assert.equal(next.chapter_revision, 8);
  assert.equal(next.base_git_ref, before.draft_base_git_ref);
  assert.ok(next.draft_content_temp === before.draft_content_temp + "再写一句。");
  const latest = await fixture.draft();
  assert.equal(latest.draft_revision, 6);
  assert.ok(latest.draft_content_temp === next.draft_content_temp);
  await button(page, "退出编辑").click();
  await button(page, "保留草稿稍后再编").click();
}
