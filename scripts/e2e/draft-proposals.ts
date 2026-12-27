/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：用真实浏览器核对局部采用、重登查回、撤销和手改删空，隔离未采用的建议。
 */

import assert from "node:assert/strict";
import type { Locator, Page } from "playwright-core";
import { z } from "zod";
import {
  ChapterResourceSchema,
  ChapterWorkbenchSchema,
  DirectorMessageCreateRequestSchema,
  DirectorMessageCreateResponseSchema,
  DraftAdoptionReceiptSchema,
  DraftAdoptionRequestSchema,
  DraftDiscardRequestSchema,
  DraftPatchRequestSchema,
  ProjectResourceSchema,
  SavedMaterialSchema
} from "@narrative-maestro/shared";
import { button, capture, type chapterEnvironment } from "./chapter-fixture.ts";
import { data, loginAuthor, submit } from "./m1-workspace.ts";

type Env = ReturnType<typeof chapterEnvironment>;
export async function readProposalData(page: Page, path: string) {
  const response = await page.request.get(path, { maxRedirects: 0 });
  assert.equal(response.status(), 200);
  assert.equal(response.headers()["cache-control"], "no-store");
  return z.object({ data: z.unknown() }).parse(await response.json()).data;
}
export async function selectText(area: Locator, from: number, to: number) {
  await area.focus();
  await area.evaluate(
    (el, { from, to }) => {
      if (!(el instanceof HTMLTextAreaElement)) throw new Error("不是文本框");
      el.setSelectionRange(from, to);
    },
    { from, to }
  );
}
export async function openProposals(page: Page, title: string) {
  await page.goto("/");
  const create = page.getByRole("form", { name: "创建作品" });
  await create.getByLabel("书名").fill(title);
  await create.getByLabel("让 Director 建议下一步").uncheck();
  const book = ProjectResourceSchema.parse(
    await data(await submit(page, button(page, "创建作品"), "/api/v1/projects"))
  );
  const route = "/projects/" + book.id,
    base = "/api/v1" + route;
  await page.waitForURL(route + "/inspiration");
  await page.getByRole("link", { name: "章节创作" }).click();
  const form = page.getByRole("form", { name: "创建章节" });
  await form.getByLabel("章节号").fill("1");
  await form.getByLabel("章节标题").fill("无人的渡口");
  const chapter = ChapterResourceSchema.parse(
    await data(await submit(page, button(page, "创建章节"), base + "/chapters"))
  );
  const url = route + "/chapters/" + chapter.id,
    api = "/api/v1/chapters/" + chapter.id;
  await page.waitForURL(url);
  await button(page, "开始写作").click();
  const editor = page.getByRole("region", { name: "编辑工作稿" });
  const source = editor.getByRole("textbox", { name: "正文与格式标记" });
  const candidate = editor.getByRole("textbox", { name: "建议正文" });
  const history = editor.getByRole("region", { name: "上次采纳" });
  const at = async () =>
    ChapterWorkbenchSchema.parse(await readProposalData(page, api + "/workbench?include_adoptions=true"));
  const save = async (text: string) => {
    if (!(await source.isVisible())) await button(page, "显示格式标记").click();
    await source.fill(text);
    const saved = await submit(page, button(page, "保存工作稿"), api + "/draft", "PATCH");
    const body = DraftPatchRequestSchema.parse(saved.request().postDataJSON());
    assert.ok(!body.adopt_current_base && body.draft_content_temp === text);
    await editor.getByText(/草稿已保存到作品/u).waitFor();
    assert.ok((await at()).draft.draft_content_temp === text);
  };
  const ask = async (name: string) => {
    const response = await submit(page, button(page, name), base + "/director/messages");
    const turn = DirectorMessageCreateResponseSchema.parse(await data(response));
    return turn.assistant_message.proposal?.writing_id;
  };
  const apply = async () => {
    const applied = await submit(page, button(page, "采用到工作稿"), api + "/draft/adoptions");
    assert.equal(applied.status(), 201);
    const input = DraftAdoptionRequestSchema.parse(applied.request().postDataJSON());
    const result = DraftAdoptionReceiptSchema.parse(await data(applied));
    await page.getByText(/已采用到工作稿/u).waitFor();
    return { input, result };
  };
  const reopen = async (env?: Env) => {
    await button(page, "退出编辑").click();
    await button(page, "保留草稿稍后再编").click();
    await button(page, "继续编辑").waitFor();
    if (env) {
      await submit(page, button(page, "退出登录"), "/api/auth/logout");
      await loginAuthor(page, env);
      await page.getByRole("form", { name: "创建作品" }).waitFor();
      await page.goto(url);
    } else await page.reload();
    await button(page, "继续编辑").click();
    if (env) await button(page, "允许检查本机副本").click();
    await button(page, "显示格式标记").click();
    await source.waitFor();
  };
  return { editor, source, candidate, history, base, api, url, at, save, ask, apply, reopen, chapter };
}
export async function verifyProposals(page: Page, env: Env, title: string, shots: string) {
  const writes: string[] = [],
    errors: string[] = [];
  let signedOut = false;
  page.on("pageerror", (e) => errors.push(e.name));
  page.on("response", (r) => {
    const p = new URL(r.url()).pathname;
    if (r.ok() && p === "/api/auth/logout") signedOut = true;
    if (r.ok() && p === "/api/auth/dev-login") signedOut = false;
    if (signedOut && p === "/api/v1/auth/me" && r.status() === 401) return;
    if (p.startsWith("/api/") && r.status() >= 400) errors.push(p + " " + String(r.status()));
  });
  page.on("request", (req) => {
    const p = new URL(req.url()).pathname;
    if (req.method() === "POST" && p.endsWith("/draft/adoptions")) writes.push(p);
  });
  console.log("本章讨论、拒绝和对照不改稿");
  const { editor, source, candidate, history, base, api, at, save, ask, apply, reopen, chapter } =
    await openProposals(page, title);
  const text = "远处的船靠了岸。  \n门🔑后，雨停了。\n";
  await save(text);
  await button(page, "和 Director 商量").click();
  const panel = editor.getByRole("region", { name: "写作建议" });
  await panel.getByText(/整章正文和关联安排/u).waitFor();
  assert.equal(await button(page, "参考本书").getAttribute("aria-pressed"), "true");
  await button(page, "只看选段").click();
  await selectText(panel.getByRole("textbox", { name: "选择改写范围" }), 0, 3);
  await capture(shots, "selection-discussion", panel);
  const discussion = await submit(page, button(page, "只讨论"), base + "/director/messages");
  const { workspace } = DirectorMessageCreateRequestSchema.parse(discussion.request().postDataJSON());
  assert.equal(workspace?.scope, "selection");
  assert.deepEqual(workspace.selection, { start: 0, end: 3 });
  assert.equal(
    DirectorMessageCreateResponseSchema.parse(await data(discussion)).assistant_message.proposal,
    undefined
  );
  await button(page, "参考本章").click();
  await panel.getByText(/只参考整章正文和关联安排/u).waitFor();
  await editor.getByText(/主角做了什么选择/u).waitFor();
  console.log("丢失已提交的委托回执，只按原委托核对，原消息和建议各一份");
  const inputField = editor.getByRole("textbox", { name: /想和 Director 商量/u });
  const question = "请接着写，远处响起钟声。";
  const path = base + "/director/messages";
  const writesToDirector: string[] = [];
  let original: ReturnType<typeof DirectorMessageCreateResponseSchema.parse> | undefined;
  page.on("request", (r) => {
    if (new URL(r.url()).pathname === path && r.method() === "POST") {
      const headers = r.headers();
      assert.ok(headers["idempotency-key"] && headers["x-trace-id"]);
      writesToDirector.push([headers["idempotency-key"], headers["x-trace-id"], r.postData()].join("|"));
    }
  });
  await page.route(
    env.web + path,
    async (route) => {
      const response = await route.fetch();
      try {
        assert.equal(response.status(), 200);
        original = z.object({ data: DirectorMessageCreateResponseSchema }).parse(await response.json()).data;
      } finally {
        await response.dispose();
        await route.abort("failed");
      }
    },
    { times: 1 }
  );
  await inputField.fill(question);
  await button(page, "接着写").click();
  await editor.getByText(/已找到回信/u).waitFor();
  assert.equal(await inputField.inputValue(), question);
  assert.ok(await button(page, "接着写").isDisabled());
  assert.equal(writesToDirector.length, 1);
  await candidate.waitFor();
  const conversation = editor.getByRole("region", { name: "本章对话" });
  const unread = await conversation.evaluate((box) => box.scrollHeight - box.clientHeight - box.scrollTop);
  assert.ok(unread <= 1, "本章对话应跟到新回信，能直接看到查看建议稿按钮");
  assert.ok(
    await conversation
      .getByRole("article")
      .evaluateAll((rows) => rows.every((row) => row.scrollHeight <= row.clientHeight + 1)),
    "回信和按钮应完整放在一条对话里"
  );
  await capture(shots, "request-recovery", editor.getByRole("region", { name: "写作建议" }));
  const replay = await submit(page, button(page, "继续核对这次委托"), path);
  const pair = DirectorMessageCreateResponseSchema.parse(await data(replay));
  assert.deepEqual(pair, original);
  assert.equal(writesToDirector.length, 2);
  assert.equal(writesToDirector[0], writesToDirector[1]);
  await editor.getByText(/已找到回信/u).waitFor({ state: "hidden" });
  assert.equal(await inputField.inputValue(), "");
  const id = pair.assistant_message.proposal?.writing_id;
  assert.ok(id);
  assert.equal(await conversation.getByText(new RegExp(question, "u")).count(), 1);
  const proposal = await candidate.inputValue();
  const offset = proposal.indexOf("钟声");
  assert.ok(offset >= 0);
  await capture(shots, "suggestion", editor.getByRole("region", { name: "写作建议" }));
  await button(page, "对比原稿").click();
  await button(page, "返回修改选择").click();
  await button(page, "暂时不用").click();
  assert.equal((await at()).last_adoption, null);
  assert.equal(writes.length, 0);
  console.log("从主会话查回同一份建议，仅接写两个字");
  await button(page, "查看本章对话").click();
  await button(page, "查看建议稿").click();
  assert.ok((await candidate.inputValue()) === proposal);
  await editor.getByLabel("只用建议中选中的文字").check();
  await selectText(candidate, offset, offset + 2);
  await button(page, "对比原稿").click();
  const dialog = page.getByRole("dialog", { name: "确认要采用的改动" });
  assert.doesNotMatch(await dialog.innerText(), /\b(?:LF|CRLF)\b|反斜线|来源|writer_id|writing_id/iu);
  await dialog.getByLabel("显示空格和换行符").check();
  await dialog.getByText("LF", { exact: true }).first().waitFor();
  await dialog.getByLabel("显示空格和换行符").uncheck();
  await dialog.getByText(/采用后 · 原文/u).click();
  assert.ok((await dialog.locator("details[open] pre").textContent()) === text + "钟声");
  await capture(shots, "proposal", dialog);
  const { input, result } = await apply();
  assert.deepEqual(input.source, { start: offset, end: offset + 2 });
  assert.ok("writing_id" in input);
  assert.equal(input.writing_id, id);
  assert.equal(input.action, "insert");
  assert.deepEqual(input.target, { start: Array.from(text).length, end: Array.from(text).length });
  const adopted = await at(),
    last = adopted.last_adoption;
  assert.ok(adopted.draft.draft_content_temp === text + "钟声" && adopted.draft.draft_revision === 3);
  assert.deepEqual(last, {
    adoption_id: result.adoption_id,
    before_version_id: result.before_version_id,
    writing_id: id,
    chapter_revision: 1,
    draft_revision: 3
  });
  console.log("退出重登核对采纳前原件和建议，按原稿恢复");
  await reopen(env);
  assert.ok((await source.inputValue()) === text + "钟声");
  await button(page, "查看上次采纳").click();
  await history.getByText("当时选用的建议").click();
  assert.ok((await history.locator("details[open] pre").textContent()) === proposal);
  await history.getByText(/采纳前 · 原文/u).click();
  assert.ok((await history.locator("details[open] pre").last().textContent()) === text);
  await capture(shots, "adoption", history);
  const restored = await submit(page, button(page, "撤销这次采纳"), api + "/draft", "PATCH");
  assert.ok(DraftPatchRequestSchema.parse(restored.request().postDataJSON()).draft_content_temp === text);
  await page.getByText(/已恢复采纳前的工作稿/u).waitFor();
  const after = await at();
  assert.ok(after.draft.draft_content_temp === text && after.draft.draft_revision === 4);
  assert.deepEqual(after.last_adoption, last);
  console.log("再次采纳，未同步修改阻止撤销，清空重开保留空稿");
  await button(page, "和 Director 商量").click();
  const second = await ask("接着写");
  assert.ok(second && second !== id);
  await candidate.waitFor();
  await button(page, "对比原稿").click();
  await apply();
  const again = await at();
  assert.ok(
    again.last_adoption && "writing_id" in again.last_adoption && again.last_adoption.writing_id === second
  );
  assert.ok(again.draft.draft_content_temp === text + proposal);
  await button(page, "查看上次采纳").click();
  await button(page, "撤销这次采纳").waitFor();
  if (!(await source.isVisible())) await button(page, "显示格式标记").click();
  const later = "我写的另一个结尾。";
  await source.fill(later);
  await button(page, "撤销这次采纳").waitFor({ state: "detached" });
  await submit(page, button(page, "保存工作稿"), api + "/draft", "PATCH");
  await editor.getByText(/草稿已保存到作品/u).waitFor();
  await reopen();
  assert.ok((await source.inputValue()) === later);
  await button(page, "查看上次采纳").click();
  await history.getByText(/稿件已有更新/u).waitFor();
  assert.equal(await button(page, "撤销这次采纳").count(), 0);
  await save("");
  await reopen();
  assert.equal(await source.inputValue(), "");
  await button(page, "查看上次采纳").click();
  await history.getByText(/稿件已有更新/u).waitFor();
  await capture(shots, "preserved", history);
  assert.equal(await button(page, "撤销这次采纳").count(), 0);
  const empty = await at();
  assert.ok(
    empty.draft.has_unpublished_draft &&
      empty.draft.draft_content_temp === "" &&
      empty.draft.draft_revision === 7
  );
  assert.deepEqual(empty.last_adoption, again.last_adoption);
  const first = SavedMaterialSchema.parse(
    await readProposalData(
      page,
      base + "/materials/manuscript/" + chapter.id + "/versions/" + result.before_version_id
    )
  );
  assert.ok("chapter_id" in first.original && first.original.content === text);
  assert.deepEqual(writes, [api + "/draft/adoptions", api + "/draft/adoptions"]);
  assert.equal(empty.current_version_id, null);
  assert.equal(empty.report, null);
  assert.equal(empty.approval, null);
  console.log("从已存空稿与没有手稿分别起草、对比、采用、撤销，核对恢复状态");
  for (const hasDraft of [true, false]) {
    const initial = await at();
    assert.equal(initial.draft.has_unpublished_draft, hasDraft);
    await button(page, "和 Director 商量").click();
    const version = await ask("起草一版");
    assert.ok(version);
    await candidate.waitFor();
    await button(page, "对比原稿").click();
    const saved = await apply();
    assert.ok(
      saved.input.compared &&
        saved.input.action === "replace" &&
        "writing_id" in saved.input &&
        saved.input.writing_id === version
    );
    const adopted = await at();
    assert.ok(adopted.draft.draft_content_temp === proposal);
    await button(page, "查看上次采纳").click();
    const undo = button(page, "撤销这次采纳");
    if (hasDraft) {
      const restored = await submit(page, undo, api + "/draft", "PATCH");
      assert.equal(DraftPatchRequestSchema.parse(restored.request().postDataJSON()).draft_content_temp, "");
      await page.getByText(/已恢复采纳前的工作稿/u).waitFor();
    } else {
      await undo.click();
      await button(page, "保留工作稿").click();
      assert.deepEqual(await at(), adopted);
      await undo.click();
      const confirm = page.getByRole("dialog", { name: "撤销这次采纳？" });
      assert.doesNotMatch(await confirm.innerText(), /Git|原始依据|来源|版本号/u);
      assert.equal(await confirm.locator("pre").count(), 1);
      await capture(shots, "undo-blank", confirm);
      const undoResult = await submit(page, button(page, "确认撤销"), api + "/draft/discard");
      assert.deepEqual(DraftDiscardRequestSchema.parse(undoResult.request().postDataJSON()), {
        draft_revision: adopted.draft.draft_revision,
        chapter_revision: initial.chapter_revision,
        base_git_ref: initial.git_ref
      });
      await page.getByText(/已撤销这次采纳/u).waitFor();
    }
    const restored = await at();
    assert.equal(restored.draft.has_unpublished_draft, hasDraft);
    assert.equal(restored.draft.draft_content_temp, hasDraft ? "" : null);
    assert.equal(restored.draft.draft_revision, initial.draft.draft_revision + 2);
    assert.deepEqual(restored.last_adoption, adopted.last_adoption);
    if (hasDraft) {
      await button(page, "丢弃").click();
      await submit(page, button(page, "确认丢弃"), api + "/draft/discard");
      await page.getByText(/已丢弃草稿/u).waitFor();
      await button(page, "开始写作").click();
    }
  }
  await page.reload();
  await button(page, "开始写作").waitFor();
  const blank = await at();
  assert.equal(blank.draft.has_unpublished_draft, false);
  assert.equal(blank.draft.draft_revision, 12);
  assert.deepEqual(
    writes,
    Array.from({ length: 4 }, () => api + "/draft/adoptions")
  );
  assert.equal(signedOut, false);
  assert.deepEqual(errors, []);
  console.log("重登撤销和删空通过");
  await page.close();
  return {
    adoptions: writes.length,
    recovered: true,
    unchangedOriginal: true,
    emptyRevision: empty.draft.draft_revision,
    blankRevision: blank.draft.draft_revision
  };
}
