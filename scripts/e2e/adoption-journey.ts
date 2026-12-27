/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：实跑作者选区、两窗竞争及重登回读，按采纳前原件核对两次独立选择。
 */

import assert from "node:assert/strict";
import type { Page } from "playwright-core";
import { z } from "zod";
import {
  DraftAdoptionRequestSchema,
  MaterialEntrySchema,
  SavedMaterialSchema
} from "@narrative-maestro/shared";
import { parseIdempotencyKey } from "../../apps/web/src/api/idempotency.ts";
import { button, capture, type chapterEnvironment } from "./chapter-fixture.ts";
import { loginAuthor, submit } from "./m1-workspace.ts";
import { openProposals, selectText, readProposalData } from "./draft-proposals.ts";

type Book = Awaited<ReturnType<typeof openProposals>>;
type Env = ReturnType<typeof chapterEnvironment>;

async function askRewrite(page: Page, b: Book, question: string, start: number, end: number) {
  await button(page, "和 Director 商量").click();
  await b.editor.getByLabel("想和 Director 商量什么？").fill(question);
  await button(page, "只看选段").click();
  const area = b.editor.getByRole("textbox", { name: "选择改写范围" });
  if (start === 1 && end === 3) {
    await area.press("Control+Home");
    await area.press("ArrowRight");
    await area.press("Shift+ArrowRight");
    assert.deepEqual(
      await area.evaluate((el) =>
        el instanceof HTMLTextAreaElement ? [el.selectionStart, el.selectionEnd, el.readOnly] : []
      ),
      [start, end, true],
      "键盘须只选中一把钥匙"
    );
    await area.press("Backspace");
    assert.equal(await area.inputValue(), "门🔑后");
  } else await selectText(area, start, end);
  const id = await b.ask("请改写选中的文字");
  assert.ok(id);
  await b.candidate.waitFor();
  return id;
}

async function openTurn(page: Page, question: string) {
  const conversation = page.getByRole("region", { name: "本章对话" });
  const turn = conversation.getByRole("article").filter({ hasText: question });
  await turn.getByRole("button", { name: "查看建议稿" }).click();
}
async function preview(page: Page, word: string, expected: string) {
  const editor = page.getByRole("region", { name: "编辑工作稿" });
  const area = editor.getByRole("textbox", { name: "建议正文" });
  const text = await area.inputValue();
  const start = text.indexOf(word);
  assert.ok(start >= 0);
  await editor.getByLabel("只用建议中选中的文字").check();
  if (word === "钟声") {
    await area.press("Control+Home");
    for (let i = 0; i < start; i++) await area.press("ArrowRight");
    await area.press("Shift+ArrowRight");
    await area.press("Shift+ArrowRight");
  } else await selectText(area, start, start + word.length);
  await button(page, "对比原稿").click();
  const dialog = page.getByRole("dialog", { name: "确认要采用的改动" });
  await dialog.getByText(/采用后 · 原文/u).click();
  assert.ok(
    (await dialog.locator("details[open] pre").textContent()) === expected,
    "对比显示的结果与所选位置不符"
  );
  return dialog;
}

// 两个独立编辑器都点确认。先发的请求最后才送达真实 API，不拦截或改造响应。
async function race(page: Page, b: Book, env: Env, question: string, id: string, shots: string) {
  const browser = page.context().browser();
  assert.ok(browser);
  const context = await browser.newContext({
    baseURL: env.web,
    locale: "zh-CN",
    viewport: page.viewportSize()
  });
  context.setDefaultTimeout(30_000);
  const late = await context.newPage();
  const errors: string[] = [];
  late.on("pageerror", (error) => errors.push(error.name));
  const path = b.api + "/draft/adoptions";
  let release!: () => void;
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  try {
    await late.goto("/");
    await loginAuthor(late, env);
    await late.getByRole("form", { name: "创建作品" }).waitFor();
    await late.goto(b.url);
    await button(late, "继续编辑").click();
    await button(late, "和 Director 商量").click();
    await button(late, "查看本章对话").click();
    await openTurn(late, question);
    await preview(late, "石巷", "雨停了。石巷");
    await late.route(
      "**" + path,
      async (route) => {
        await hold;
        await route.continue();
      },
      { times: 1 }
    );
    const [delayed] = await Promise.all([
      late.waitForRequest((r) => r.method() === "POST" && new URL(r.url()).pathname === path),
      button(late, "采用到工作稿").click()
    ]);
    const [first, selected] = await Promise.all([
      page.waitForRequest((r) => r.method() === "POST" && new URL(r.url()).pathname === path),
      b.apply()
    ]);
    release();
    const result = await delayed.response();
    assert.ok(result);
    assert.equal(result.status(), 409);
    z.object({ error_code: z.literal("chapter.draft_revision_conflict") }).parse(await result.json());
    const keys = [delayed, first].map((r) => parseIdempotencyKey(r.headers()["idempotency-key"]));
    assert.ok(keys.every((k) => k.startsWith("chapter.draft.adopt:")) && new Set(keys).size === 2);
    const second = DraftAdoptionRequestSchema.parse(delayed.postDataJSON());
    for (const input of [selected.input, second]) {
      assert.ok("writing_id" in input);
      assert.equal(input.writing_id, id);
      assert.equal(input.draft_revision, 5);
      assert.equal(input.action, "replace");
      assert.deepEqual(input.target, { start: 4, end: 8 });
    }
    assert.notDeepEqual(second.source, selected.input.source);
    await late.getByText(/版本有冲突，已暂停自动保存/u).waitFor();
    const conflict = late.getByRole("dialog", { name: "比较冲突正文" });
    const visible = await conflict.innerText();
    assert.ok(
      visible.includes("雨停了。钟声") &&
        visible.includes("雨停了。雨停了。") &&
        visible.includes("尚无正式版")
    );
    assert.doesNotMatch(visible, /Git|writing_id|error_code|request_id|石巷/u);
    await capture(shots, "late-choice", conflict);
    assert.deepEqual(errors, []);
    return selected.result;
  } finally {
    release();
    await context.close();
  }
}

export async function verifyAdoptionJourney(page: Page, env: Env, title: string, shots: string) {
  const b = await openProposals(page, title);
  const errors: string[] = [];
  const writes: string[] = [];
  page.on("pageerror", (e) => errors.push(e.name));
  page.on("request", (req) => {
    if (req.method() === "POST" && new URL(req.url()).pathname === b.api + "/draft/adoptions")
      writes.push(parseIdempotencyKey(req.headers()["idempotency-key"]));
  });
  console.log("仅换钥匙，预览后选区变化必须重新对比");
  const first = "门🔑后";
  await b.save(first);
  const id = await askRewrite(page, b, "只改钥匙", 1, 3);
  const advice = await b.candidate.inputValue();
  await preview(page, "钟", "门钟后");
  await b.candidate.evaluate((el) => {
    if (!(el instanceof HTMLTextAreaElement)) throw new Error("不是建议框");
    el.setSelectionRange(0, 1);
  });
  await button(page, "采用到工作稿").click();
  await b.editor.getByText(/文字或选择有变化/u).waitFor();
  assert.equal(writes.length, 0);
  assert.equal((await b.at()).last_adoption, null);
  const dialog = await preview(page, "钟", "门钟后");
  await capture(shots, "key-only", dialog);
  const key = await b.apply();
  assert.deepEqual(key.input.target, { start: 1, end: 2 });
  assert.equal(key.input.action, "replace");
  assert.ok("writing_id" in key.input);
  assert.equal(key.input.writing_id, id);
  const changed = await b.at();
  assert.equal(changed.draft.draft_content_temp, "门钟后");
  assert.equal(changed.last_adoption?.adoption_id, key.result.adoption_id);
  await b.reopen(env);
  assert.equal(await b.source.inputValue(), "门钟后");
  await button(page, "查看上次采纳").click();
  await b.history.getByText("当时选用的建议").click();
  assert.ok((await b.history.locator("details[open] pre").textContent()) === advice);
  await b.history.getByText(/采纳前 · 原文/u).click();
  assert.equal(await b.history.locator("details[open] pre").last().textContent(), first);
  await submit(page, button(page, "撤销这次采纳"), b.api + "/draft", "PATCH");
  await b.editor.getByText(/已恢复采纳前的工作稿/u).waitFor();
  const undone = await b.at();
  assert.equal(undone.draft.draft_content_temp, first);
  assert.deepEqual(undone.last_adoption, changed.last_adoption);
  assert.equal(undone.draft.draft_revision, 4);

  console.log("两句同文只换后一句，双窗口异键与迟到确认");
  const repeat = "雨停了。雨停了。";
  const question = "只替换第二句，第一句保持原样。";
  await b.save(repeat);
  const other = await askRewrite(page, b, question, 4, 8);
  assert.notEqual(other, id);
  await preview(page, "钟声", "雨停了。钟声");
  const accepted = await race(page, b, env, question, other, shots);
  const final = await b.at();
  assert.equal(final.draft.draft_content_temp, "雨停了。钟声");
  assert.equal(final.draft.draft_revision, 6);
  assert.equal(final.last_adoption?.adoption_id, accepted.adoption_id);
  assert.equal(final.current_version_id, null);
  assert.equal(final.report, null);
  assert.equal(final.approval, null);

  const list = b.base + "/materials/manuscript/" + b.chapter.id + "/versions";
  const points = z.array(MaterialEntrySchema).parse(await readProposalData(page, list));
  const before = points.filter((p) => p.operation === "before_replace");
  assert.deepEqual(
    before.map((p) => p.revision),
    [5, 3, 2]
  );
  assert.equal(before[0]?.id, accepted.before_version_id);
  assert.equal(before[2]?.id, key.result.before_version_id);
  for (const [entry, text] of [
    [before[0], repeat],
    [before[1], "门钟后"],
    [before[2], first]
  ] as const) {
    assert.ok(entry);
    const record = SavedMaterialSchema.parse(await readProposalData(page, list + "/" + entry.id));
    assert.ok("chapter_id" in record.original && record.original.content === text);
    assert.equal(record.original.draft_revision, entry.revision);
  }
  console.log("旧建议即便原句相同也只可对照，本机修改独立保存");
  await b.reopen();
  assert.equal(await b.source.inputValue(), "雨停了。钟声");
  await button(page, "和 Director 商量").click();
  await button(page, "查看本章对话").click();
  await openTurn(page, question);
  await b.editor.getByText(/针对之前的稿子/u).waitFor();
  assert.equal(await button(page, "对比原稿").count(), 0);
  await button(page, "暂时不用").click();
  await b.source.fill(repeat);
  assert.ok(await button(page, "只看选段").isDisabled());
  await submit(page, button(page, "保存工作稿"), b.api + "/draft", "PATCH");
  await b.editor.getByText(/草稿已保存到作品/u).waitFor();
  await openTurn(page, question);
  await b.editor.getByText(/针对之前的稿子/u).waitFor();
  assert.equal(await button(page, "对比原稿").count(), 0);
  console.log("指定位置后先阻止无选择预览，键盘移动到第一字后允许插入");
  await button(page, "暂时不用").click();
  assert.ok(await b.ask("起草一版"));
  await b.editor.getByLabel("指定放入原稿的位置").check();
  await button(page, "对比原稿").click();
  assert.equal(await dialog.count(), 0, "尚未选定插入位置");
  await b.editor.getByText(/点选插入处或选中要替换/u).waitFor();
  const destination = b.editor.getByRole("textbox", { name: "选择放入位置" });
  await destination.press("Home");
  await destination.press("ArrowRight");
  await preview(page, "钟", "雨钟停了。雨停了。");
  await button(page, "返回修改选择").click();
  await button(page, "暂时不用").click();
  assert.equal(writes.length, 2);
  await b.save("");
  await b.reopen();
  assert.equal(await b.source.inputValue(), "");
  const empty = await b.at();
  assert.equal(empty.draft.draft_revision, 8);
  assert.deepEqual(empty.last_adoption, final.last_adoption);
  await button(page, "查看上次采纳").click();
  await b.history.getByText(/稿件已有更新/u).waitFor();
  assert.equal(await button(page, "撤销这次采纳").count(), 0);
  assert.deepEqual(errors, []);
  assert.equal(writes.length, 2);
  assert.equal(new Set(writes).size, 2);
  return {
    adoptions: writes.length,
    recovered: true,
    originals: before.length,
    lateStatus: 409,
    emptyRevision: empty.draft.draft_revision
  };
}
