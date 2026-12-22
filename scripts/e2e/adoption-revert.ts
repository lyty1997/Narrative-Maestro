/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：两处独立登录复验撤销确认期间回退正式版，比较最终正文、云端工作稿和本机副本。
 */

import assert from "node:assert/strict";
import type { Page } from "playwright-core";
import { z } from "zod";
import {
  ChapterRevertRequestSchema,
  ChapterWorkbenchSchema,
  DraftDiscardRequestSchema,
  type ChapterResource
} from "@narrative-maestro/shared";
import { readLocalCopy } from "./chapter-evidence.ts";
import { button, capture, type ChapterFixture, type chapterEnvironment } from "./chapter-fixture.ts";
import { readProposalData } from "./draft-proposals.ts";
import { loginAuthor, submit } from "./m1-workspace.ts";

async function revertFromHistory(
  page: Page,
  path: string,
  target: ChapterResource,
  current: ChapterResource
) {
  assert.ok(target.git_ref);
  await button(page, "查看版本历史").click();
  const list = page.getByRole("list", { name: "版本列表" });
  const row = list.getByRole("listitem").filter({ has: page.getByText(target.git_ref, { exact: true }) });
  await row.getByRole("button", { name: /查看正文/u }).click();
  await button(page, "恢复此版本").click();
  const modal = page.getByRole("dialog", { name: "恢复到这个版本？" });
  await modal.getByText(/现有草稿会保留/u).waitFor();
  await modal.getByLabel("恢复后重新提交审核").uncheck();
  const response = await submit(page, button(page, "确认恢复"), path + "/revert");
  const body = ChapterRevertRequestSchema.parse(response.request().postDataJSON());
  assert.equal(body.target_sha, target.git_ref);
  assert.equal(body.chapter_revision, current.revision);
  assert.equal(body.submit_for_review, false);
  await page.getByText(/已恢复正文并保存为新版本/u).waitFor();
}

export async function verifyRevertedUndo(
  page: Page,
  fixture: ChapterFixture,
  env: ReturnType<typeof chapterEnvironment>,
  shots: string,
  first: ChapterResource,
  approved: ChapterResource
) {
  console.log("采纳前只有正式版，在另一设备回退后确认撤销");
  const path = fixture.url;
  const workbench = async () =>
    ChapterWorkbenchSchema.parse(await readProposalData(page, path + "/workbench?include_adoptions=true"));
  const before = await workbench();
  assert.equal(before.draft.has_unpublished_draft, false);
  assert.ok(approved.git_ref && approved.content_markdown && approved.git_ref !== first.git_ref);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.name));
  await button(page, "编辑章节正文").click();
  await button(page, "和 Director 商量").click();
  await submit(
    page,
    button(page, "接着写"),
    "/api/v1/projects/" + approved.project_id + "/director/messages"
  );
  const suggestion = await page.getByRole("textbox", { name: "建议正文" }).inputValue();
  assert.ok(suggestion.length > 0);
  await button(page, "对比原稿").click();
  const adoption = await submit(page, button(page, "采用到工作稿"), path + "/draft/adoptions");
  assert.equal(adoption.status(), 201);
  await page.getByText(/已采用到工作稿/u).waitFor();
  const adopted = await workbench();
  assert.ok(adopted.last_adoption);
  assert.ok(adopted.draft.draft_content_temp === approved.content_markdown + suggestion);
  assert.equal(adopted.draft.draft_base_git_ref, approved.git_ref);
  await button(page, "查看上次采纳").click();
  await button(page, "撤销这次采纳").click();
  await page
    .getByRole("dialog", { name: "撤销这次采纳？" })
    .getByText(/保留原来的正式版/u)
    .waitFor();
  const copy = await readLocalCopy(page, approved.id);
  assert.ok(copy);
  const browser = page.context().browser();
  assert.ok(browser);
  const context = await browser.newContext({
    baseURL: env.web,
    locale: "zh-CN",
    viewport: page.viewportSize()
  });
  context.setDefaultTimeout(30_000);
  try {
    const peer = await context.newPage();
    peer.on("pageerror", (error) => errors.push(error.name));
    await peer.goto("/");
    await loginAuthor(peer, env);
    await peer.getByRole("form", { name: "创建作品" }).waitFor();
    await peer.goto(page.url());
    await revertFromHistory(peer, path, first, approved);
    const changed = await fixture.read();
    assert.equal(changed.revision, approved.revision + 1);
    assert.notEqual(changed.git_ref, approved.git_ref);
    assert.ok(changed.content_markdown === first.content_markdown);
    const [response] = await Promise.all([
      page.waitForResponse(
        (r) => r.request().method() === "POST" && new URL(r.url()).pathname === path + "/draft/discard"
      ),
      button(page, "确认撤销").click()
    ]);
    assert.deepEqual(DraftDiscardRequestSchema.parse(response.request().postDataJSON()), {
      draft_revision: adopted.draft.draft_revision,
      chapter_revision: approved.revision,
      base_git_ref: approved.git_ref
    });
    assert.equal(response.status(), 409);
    z.object({ error_code: z.literal("chapter.revision_conflict") }).parse(await response.json());
    const conflict = page.getByRole("dialog", { name: "比较冲突正文" });
    const warning = conflict.getByText(/章节版本已变，这次没有撤销采纳/u);
    await warning.waitFor();
    assert.ok(
      await warning.evaluate((el) => {
        const rect = el.getBoundingClientRect();
        return el.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
      }),
      "作者应能直接看到撤销未执行的提示"
    );
    await capture(shots, "undo-reverted", conflict);
    assert.equal(await page.getByText(/已撤销这次采纳/u).count(), 0);
    const latest = await workbench();
    assert.deepEqual(latest.draft, adopted.draft);
    assert.deepEqual(latest.last_adoption, adopted.last_adoption);
    assert.equal(latest.git_ref, changed.git_ref);
    assert.ok((await readLocalCopy(page, approved.id)) === copy, "撤销冲突不得清理或改写本机副本");
    assert.deepEqual(errors, []);
    return { conflict: response.status(), draftPreserved: true, localPreserved: true };
  } finally {
    await context.close();
  }
}
