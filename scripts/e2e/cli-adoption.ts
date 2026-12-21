/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：用两个独立登录比较外部交稿，验证只保留所选建议、重登撤销及正式版本隔离。
 */

import assert from "node:assert/strict";
import { z } from "zod";
import type { Page } from "playwright-core";
import {
  ChapterWorkbenchSchema,
  CliContributionReceiptSchema,
  createUuidV7,
  DraftAdoptionRequestSchema,
  DraftAdoptionReceiptSchema
} from "@narrative-maestro/shared";
import { button, capture } from "./chapter-fixture.ts";
import { api, env } from "./cli-browser.ts";
import { authorize, checkSample, revoke, type Product } from "./cli-approval.ts";
import { login, reenter } from "./cli-author.ts";
import { withTerminal } from "./cli-terminal.ts";
import type { SampleBook } from "./cli-manuscript.ts";
import { readProposalData } from "./draft-proposals.ts";
import { submit, data } from "./m1-workspace.ts";

const original = "夜船靠岸。🔑\r\n雨停了。雨停了。  ";
const earlier = "她把信沉入江底。";
const wanted = "她将钥匙🗝️缝进船帆。\r\n天明前，潮水带来了回信。  ";
const drafts = "外部助手的候选稿";
const visible = (s: string) => s.replaceAll("\r\n", "\n");
// 旧入口的声明为固定样本。相同正文也必须由原交稿决定署名。
const past = [
  [undefined, "外部助手"],
  ["external_agent", "外部助手"],
  ["codex_subagent", "外部助手 · Codex 子代理"],
  ["codex", "外部助手 · Codex"],
  ["antigravity", "外部助手 · Antigravity"],
  ["claude_code", "外部助手 · Claude Code"]
] as const;
const pastText = "她把钥匙留在了渡口。";

async function receive(page: Page, book: SampleBook) {
  const products: Product[] = [];
  const baseline = await book.audit();
  await withTerminal(
    api,
    async (t) => {
      const { basis_id } = await authorize(page, book, t, "请给两种结局，再谈谈各自的取舍。");
      for (const [kind, text, executor] of [
        ...past.map(([source]) => ["draft", pastText, source] as const),
        // 每页十二份，最近一页含两份候选和十份其他意见。
        ...Array.from(
          { length: 8 },
          (_, i) => ["discussion", "补充建议 " + String(i + 1), "external_agent"] as const
        ),
        ["draft", earlier, "codex"],
        ["draft", wanted, "antigravity"],
        ["discussion", "可以让钥匙充当伏笔。", "external_agent"],
        ["review_note", "她已经知道钥匙的用途了吗？", "claude_code"]
      ] as const) {
        const receipt = CliContributionReceiptSchema.parse(
          await t.send({ op: "submit", kind, basis_id, text, executor, operation_id: createUuidV7() })
        );
        assert.equal(receipt.executor, executor);
        products.push({ receipt, text });
      }
      await revoke(page);
      assert.deepEqual(await t.send({ op: "context" }), { error_code: "cli.grant_invalid" });
    },
    "isolated"
  );
  await checkSample(book, baseline, products);
  const first = products.find((product) => product.text === earlier)?.receipt,
    second = products.find((product) => product.text === wanted)?.receipt;
  assert.ok(first && second && first.contribution_id !== second.contribution_id);
  return { other: first.contribution_id, selected: second.contribution_id };
}

async function openEditor(page: Page, book: SampleBook) {
  await page.goto("/projects/" + book.id + "/chapters/" + book.chapterId);
  await button(page, "继续编辑").click();
  const permission = button(page, "允许检查本机副本");
  await permission.or(button(page, drafts)).first().waitFor();
  if (await permission.isVisible()) await permission.click();
  await button(page, drafts).waitFor();
}

async function choose(page: Page, rank: number, expected: string) {
  const editor = page.getByRole("region", { name: "编辑工作稿" });
  const buttons = editor.getByRole("button", { name: /^候选 \d+ ·/u });
  await buttons.nth(1).waitFor();
  assert.equal(await buttons.count(), 2);
  const label = expected === wanted ? "外部助手 · Antigravity" : "外部助手 · Codex";
  assert.ok((await buttons.nth(rank - 1).innerText()).includes(label));
  await buttons.nth(rank - 1).click();
  const field = editor.getByRole("textbox", { name: "建议正文" });
  await field.waitFor();
  assert.ok((await field.inputValue()) === visible(expected), "所显示的候选与选中项不符");
  await editor.getByRole("region", { name: "建议稿" }).getByText(label, { exact: true }).waitFor();
  assert.equal(await buttons.nth(rank - 1).getAttribute("aria-pressed"), "true");
}

async function preview(page: Page, expected: string) {
  await button(page, "对比原稿").click();
  const dialog = page.getByRole("dialog", { name: "确认要采用的改动" });
  await dialog
    .getByText(expected === wanted ? "外部助手 · Antigravity" : "外部助手 · Codex", { exact: true })
    .waitFor();
  await dialog.getByText(/采用后 · 原文/u).click();
  assert.ok((await dialog.locator("details[open] pre").textContent()) === expected, "对比页与待应用稿件不符");
  return dialog;
}

async function olderDrafts(page: Page, shots: string) {
  await button(page, "查找更早的候选稿").click();
  const section = page.getByRole("region", { name: "写作建议" });
  const items = section.getByRole("button", { name: /^候选 \d+ ·/u });
  await items.nth(past.length + 1).waitFor();
  assert.equal(await items.count(), past.length + 2);
  for (const [i, [, label]] of past.toReversed().entries()) {
    const item = items.nth(i + 2);
    assert.equal((await item.innerText()).split("\n")[0], "候选 " + String(i + 3) + " · " + label);
    await item.click();
    const preview = section.getByRole("region", { name: "建议稿" });
    await preview.getByText(label, { exact: true }).waitFor();
    assert.ok((await preview.getByLabel("建议正文").inputValue()) === pastText);
    assert.equal(await item.getAttribute("aria-pressed"), "true");
  }
  await capture(shots, "older", section);
  await button(page, "刷新列表").click();
  await button(page, "查找更早的候选稿").waitFor();
  assert.equal(await section.getByRole("region", { name: "建议稿" }).count(), 0);
}

async function race(page: Page, book: SampleBook, other: string, shots: string) {
  const browser = page.context().browser();
  assert.ok(browser);
  const context = await browser.newContext({
    baseURL: env.web,
    locale: "zh-CN",
    viewport: page.viewportSize()
  });
  const late = await context.newPage();
  const errors: string[] = [];
  late.on("pageerror", (e) => errors.push(e.name));
  let release!: () => void;
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  const path = book.url + "/draft/adoptions";
  const accept = "采用到工作稿";
  try {
    await login(context.request);
    await openEditor(late, book);
    await button(late, drafts).click();
    await choose(late, 2, earlier);
    await preview(late, earlier);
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
      button(late, accept).click()
    ]);
    assert.equal(
      z.object({ cli_contribution_id: z.literal(other) }).parse(delayed.postDataJSON()).cli_contribution_id,
      other
    );
    const applied = await submit(page, button(page, accept), path);
    release();
    const response = await delayed.response();
    assert.equal(response?.status(), 409);
    z.object({ error_code: z.literal("chapter.draft_revision_conflict") }).parse(await response.json());
    await late.getByText(/版本有冲突，已暂停自动保存/u).waitFor();
    const conflict = late.getByRole("dialog", { name: "比较冲突正文" });
    // 这一窗口没有未保存的本机稿。先核对正式版和云端稿，再选冲突前后的云端稿。
    const initial = await conflict.innerText();
    assert.doesNotMatch(initial, /[0-9a-f]{40}/u);
    const evidence = conflict.getByText("查看版本编号", { exact: true });
    await evidence.click();
    const reference = (await book.draft()).draft_base_git_ref;
    assert.ok(reference && (await conflict.innerText()).includes(reference));
    await evidence.click();
    assert.ok(initial.includes("驿站收到") && initial.includes("缝进船帆") && !initial.includes(earlier));
    await conflict.getByLabel("比较方向").selectOption({ label: "云端草稿 → 冲突前的云端草稿" });
    await capture(shots, "conflict-drafts", conflict);
    const text = await conflict.innerText();
    assert.ok(text.includes("缝进船帆") && text.includes("夜船靠岸") && !text.includes(earlier));
    assert.deepEqual(errors, []);
    return applied;
  } finally {
    release();
    await context.close();
  }
}

export async function verifyExternalAdoption(page: Page, book: SampleBook, shots: string) {
  console.log("外部候选 · 核对两份交稿和撤权");
  const decision = await book.approveOriginal();
  const version = await book.save(original);
  await page.goto("/projects/" + book.id + "/chapters");
  const current = async () =>
    ChapterWorkbenchSchema.parse(
      await readProposalData(page, book.url + "/workbench?include_adoptions=true")
    );
  const before = await current();
  assert.ok(before.approval?.id === decision && before.approval.version_id === before.current_version_id);
  assert.equal(before.last_adoption, null);
  const { selected, other } = await receive(page, book);
  const submitted = await book.audit();
  await reenter(page);
  await openEditor(page, book);
  await button(page, drafts).click();
  await olderDrafts(page, shots);
  await choose(page, 2, earlier);
  await preview(page, earlier);
  await button(page, "返回修改选择").click();
  await choose(page, 1, wanted);
  const section = page.getByRole("region", { name: "写作建议" });
  assert.doesNotMatch(
    await section.innerText(),
    /cli_contribution_id|writing_id|external_cli|operation_id|basis_id|[0-9a-f]{8}-[0-9a-f]{4}-/u
  );
  assert.ok(
    (await section.innerText()).includes("她把信沉入江底") &&
      (await section.innerText()).includes("她将钥匙🗝️缝进船帆")
  );
  await capture(shots, "candidates", section);
  const dialog = await preview(page, wanted);
  await capture(shots, "choice", dialog);
  assert.deepEqual(await current(), before);
  assert.deepEqual(await book.adoptions(), []);
  console.log("外部候选 · 迟到窗口不能覆盖已选的另一稿");
  const applied = await race(page, book, other, shots);
  assert.equal(applied.status(), 201);
  const command = DraftAdoptionRequestSchema.parse(applied.request().postDataJSON());
  assert.ok("cli_contribution_id" in command && command.cli_contribution_id === selected && command.compared);
  assert.equal(command.draft_revision, version);
  assert.deepEqual(command.source, { start: 0, end: Array.from(wanted).length });
  assert.deepEqual(command.target, { start: 0, end: Array.from(original).length });
  const result = DraftAdoptionReceiptSchema.parse(await data(applied));
  const last = {
    adoption_id: result.adoption_id,
    cli_contribution_id: selected,
    before_version_id: result.before_version_id,
    chapter_revision: before.chapter_revision,
    draft_revision: version + 1
  };
  const records = [
    {
      id: result.adoption_id,
      writing_id: null,
      cli_contribution_id: selected,
      before_version_id: result.before_version_id,
      result_revision: version + 1
    }
  ];
  async function verify(text: string, revision: number) {
    const now = await current();
    assert.ok(now.draft.draft_content_temp === text && now.draft.draft_revision === revision);
    assert.deepEqual(now, { ...before, draft: now.draft, last_adoption: last });
    assert.deepEqual(await book.adoptions(), records);
    const audit = await book.audit();
    assert.deepEqual(audit, { ...submitted, chapter: audit.chapter });
  }
  await page.getByText(/已采用到工作稿/u).waitFor();
  await verify(wanted, version + 1);
  async function originals() {
    for (const [id, executor, text] of [
      [selected, "antigravity", wanted],
      [other, "codex", earlier]
    ] as const) {
      const response = await page.request.get(book.path + "/cli-contributions/" + id);
      assert.equal(response.status(), 200);
      const data = z
        .object({ data: z.object({ executor: z.string(), text: z.string() }) })
        .parse(await response.json()).data;
      assert.ok(data.executor === executor && data.text === text, "候选原件署名变化");
    }
  }
  await originals();
  console.log("外部候选 · 重登看原稿、撤销、对照过期建议、清空手稿");
  await button(page, "退出编辑").click();
  await button(page, "保留草稿稍后再编").click();
  await button(page, "继续编辑").waitFor();
  await reenter(page);
  await openEditor(page, book);
  await button(page, "查看上次采纳").click();
  const history = page.getByRole("region", { name: "上次采纳" });
  await history.getByText("当时选用的建议").click();
  await history.getByText("外部助手 · Antigravity", { exact: true }).waitFor();
  assert.ok((await history.locator("details[open] pre").textContent()) === wanted);
  await history.getByText(/采纳前 · 原文/u).click();
  assert.ok((await history.locator("details[open] pre").last().textContent()) === original);
  await capture(shots, "restore", history);
  await submit(page, button(page, "撤销这次采纳"), book.url + "/draft", "PATCH");
  await page.getByText(/已恢复采纳前的工作稿/u).waitFor();
  await verify(original, version + 2);
  await originals();
  console.log("已核对两份候选的交回、采纳、重登和撤销，原件署名与文本未变化");
  await button(page, drafts).click();
  await choose(page, 2, earlier);
  await page.getByText(/原稿或参考材料已有变化/u).waitFor();
  assert.equal(await button(page, "对比原稿").count(), 0);
  await button(page, "暂时不用").click();
  await button(page, "查看源码").click();
  await page.getByRole("textbox", { name: "Markdown 源码" }).fill("");
  await submit(page, button(page, "保存工作稿"), book.url + "/draft", "PATCH");
  await page.getByText(/草稿已保存到云端/u).waitFor();
  await button(page, "查看上次采纳").click();
  await history.getByText(/稿件已有更新/u).waitFor();
  assert.equal(await button(page, "撤销这次采纳").count(), 0);
  await verify("", version + 3);
  console.log(
    "外部候选通过",
    page.viewportSize()?.width,
    "跨页 8 个候选、1 次采纳，原稿已恢复，后续删空仍有效，定稿与决定未变，报告、调用和用量均为 0。"
  );
}
