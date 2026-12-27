/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在临时样书、真实浏览器和两个独立命令行进程之间核对选择、确认、撤回和失效。
 */

import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BrowserContext, Locator } from "playwright-core";
import { z } from "zod";
import {
  CliStatusSchema,
  CliGrantSchema,
  DirectorMessageCreateResponseSchema,
  CliChatReceiptSchema,
  CliReplyReceiptSchema,
  DirectorMessageResourceSchema,
  CliContextSchema,
  createUuidV7,
  ProjectResourceSchema,
  type OperationType
} from "@narrative-maestro/shared";
import { prepareChapter, button, observe } from "./chapter-fixture.ts";
import { env, api, peerApi, open, checkBrowsers } from "./cli-browser.ts";
import { generate } from "./chapter-actions.ts";
import { addLowerVolume } from "./plan-choice.ts";
import { withTerminal, type Terminal } from "./cli-terminal.ts";

const artifacts = await mkdtemp(join(tmpdir(), "nm-cli-pair-"));
console.log("本机协作截图", artifacts);
async function denied(terminal: Terminal): Promise<void> {
  for (const op of ["status", "context"]) {
    z.strictObject({ error_code: z.literal("cli.grant_invalid") }).parse(await terminal.send({ op }));
  }
}
async function emptyQuestion(dialog: Locator, code: string): Promise<void> {
  await dialog.getByLabel("作品分享码").fill(code);
  await dialog.getByLabel("想请助手做什么").fill("请帮我看看这个故事的开场。");
}
async function cleanShot(dialog: Locator, label: string): Promise<void> {
  const text = await dialog.innerText();
  assert.ok(
    !/grant_id|project_id|external_cli|basis_id|authorization:|chapter_id|pair_code|[a-zA-Z0-9_-]{43}|[a-f0-9]{8}-[a-f0-9-]{27}/iu.test(
      text
    )
  );
  assert.ok(
    await dialog.evaluate(
      (el) =>
        el.scrollWidth <= el.clientWidth + 1 && document.documentElement.scrollWidth <= window.innerWidth + 1
    )
  );
  await dialog.screenshot({
    path: join(artifacts, label + ".png"),
    animations: "disabled",
    mask: [dialog.locator("input[placeholder]:not(:placeholder-shown)")]
  });
}
async function check(context: BrowserContext, peer: BrowserContext, width: number): Promise<void> {
  const request = context.request;
  const marker = await request.get("/nm-runtime-owner.txt", { maxRedirects: 0 });
  assert.equal(marker.status(), 200);
  assert.equal(await marker.text(), env.marker);
  const title = "灯火过桥 · " + String(width);
  const fixture = await prepareChapter(request, env, title);
  const same = await prepareChapter(
    peer.request,
    {
      ...env,
      credentials: {
        email: env.credentials.email.replace("chapters-", "other-"),
        password: z.uuid().parse(process.env["NM_PEER_PASSWORD"])
      }
    },
    title
  );
  const samePath = "/api/v1/projects/" + same.chapter.project_id + "/cli-grants";
  const peerPage = await peer.newPage();
  await peerPage.goto(env.web + "/projects/" + same.chapter.project_id + "/chapters");
  await (await open(peerPage)).getByLabel("作品分享码").waitFor();
  await button(peerPage, "取消").click();
  assert.equal((await request.get(samePath)).status(), 404);
  const project = fixture.chapter.project_id;
  const {
    data: { csrf_token: csrf }
  } = z
    .object({ data: z.object({ csrf_token: z.string().min(1) }) })
    .parse(await (await request.get("/api/auth/csrf")).json());
  const post = async (path: string, operation: OperationType, data: object): Promise<unknown> => {
    const response = await request.post("/api/v1/" + path, {
      headers: { "X-CSRF-Token": csrf, "Idempotency-Key": operation + ":" + createUuidV7() },
      data
    });
    assert.ok(response.ok(), operation + " HTTP " + String(response.status()));
    return z.object({ data: z.unknown() }).parse(await response.json()).data;
  };
  const other = ProjectResourceSchema.parse(
    await post("projects", "project.create", {
      title: title + "（另一卷）",
      template_id: "xuanhuan",
      guidance_level: "balanced",
      auto_advance: true
    })
  );
  assert.notEqual(other.id, project);
  const lower = await addLowerVolume(env, project);
  await post("projects/" + project + "/rules", "rule.create", {
    volume_id: lower,
    chapter_number: 1,
    detailed_outline: fixture.rule.detailed_outline,
    writing_constraints: { author_note: "下卷只写退潮。" },
    hook_design: { ending: "没有钟声。" }
  });
  for (let index = 1; index <= 17; index++) {
    await post("projects/" + project + "/outlines", "outline.create", {
      node_type: "chapter",
      title: "场景 " + String(index),
      body: "样书片段。"
    });
  }
  const page = await context.newPage();
  const grants = "/api/v1/projects/" + project + "/cli-grants";
  let writes = 0;
  const keys: (string | undefined)[] = [];
  const errors: string[] = [];
  page.on("request", (r) => {
    if (r.method() === "POST" && new URL(r.url()).pathname === grants) {
      writes++;
      keys.push(r.headers()["idempotency-key"]);
    }
  });
  page.on("pageerror", (e) => {
    errors.push(e.name);
  });
  await page.goto("/projects/" + project + "/chapters");
  await button(page, "外部助手").waitFor();
  await page.screenshot({ path: join(artifacts, String(width) + "-workspace.png"), animations: "disabled" });
  await withTerminal(api, (first) =>
    withTerminal(api, async (second) => {
      await denied(first);
      let dialog = await open(page);
      await emptyQuestion(dialog, first.code);
      await page.getByRole("checkbox", { name: "使用旧版本机前台", exact: true }).check();
      await button(page, "核对授权").click();
      await button(page, "取消").click();
      await dialog.waitFor({ state: "hidden" });
      await denied(first);
      assert.equal(writes, 0);
      dialog = await open(page);
      assert.equal(await dialog.getByLabel("作品分享码").inputValue(), "");
      assert.equal(
        await dialog.getByLabel("作品分享码").getAttribute("placeholder"),
        "粘贴外部助手提供的作品分享码"
      );
      assert.doesNotMatch(
        await dialog.innerText(),
        /刚在本机|他人发来|刚启动的本机工具|仅粘贴|本机获取的码/u
      );
      const pairInput = dialog.getByLabel("作品分享码");
      assert.equal(await pairInput.getAttribute("aria-describedby"), null);
      await pairInput.fill("不完整");
      assert.equal(await pairInput.getAttribute("aria-invalid"), "true");
      await dialog.getByText("作品分享码格式不对，请重新复制完整的作品分享码。").waitFor();
      await pairInput.clear();
      assert.equal(await pairInput.getAttribute("aria-describedby"), null);
      assert.ok(await dialog.getByRole("checkbox", { name: "讨论建议" }).isEnabled());
      assert.ok(await dialog.getByRole("checkbox", { name: "整章候选稿" }).isDisabled());
      assert.ok(await dialog.getByRole("checkbox", { name: "审阅意见" }).isDisabled());
      await cleanShot(dialog, String(width) + "-form");
      await emptyQuestion(dialog, first.code);
      await dialog.getByText(/允许阅读的材料 · 已选/u).click();
      const boxes = dialog.getByRole("checkbox", { name: /大纲 · 场景/u });
      await boxes.nth(16).waitFor();
      for (let n = 0; n < 16; n++) await boxes.nth(n).check();
      assert.ok(await boxes.nth(16).isDisabled());
      assert.equal(writes, 0);
      await button(page, "取消").click();
      dialog = await open(page);
      await emptyQuestion(dialog, first.code);
      const chat = dialog.getByRole("checkbox", { name: "让外部助手接着聊" });
      assert.ok(!(await chat.isChecked()));
      await chat.check();
      await dialog.getByRole("checkbox", { name: "讨论建议" }).check();
      await page.getByRole("checkbox", { name: "使用旧版本机前台", exact: true }).check();
      await button(page, "核对授权").click();
      await button(page, "返回修改").click();
      await dialog.getByLabel("作品分享码").fill(second.code);
      await page.getByRole("checkbox", { name: "使用旧版本机前台", exact: true }).check();
      await button(page, "核对授权").click();
      await dialog.getByText("未分享书稿或旧对话。").waitFor();
      await dialog.getByText(/填写任务不会自动发送消息/u).waitFor();
      await cleanShot(dialog, String(width) + "-chat");
      await button(page, "确认授权").click();
      await button(page, "收回授权").waitFor();
      const status = CliStatusSchema.parse(await second.send({ op: "status" }));
      assert.equal(status.project_id, project);
      assert.equal(status.chapter_id, null);
      assert.deepEqual(status.materials, []);
      assert.deepEqual(status.allow, ["discussion"]);
      assert.equal(status.director_chat, true);
      assert.equal(status.conversation_revision, 2);
      assert.equal(status.pending_turn_id, null);
      const input = { basis_id: status.basis_id, expected_revision: 2 };
      const question = CliChatReceiptSchema.parse(
        await second.send({
          ...input,
          op: "director.chat",
          operation_id: createUuidV7(),
          client_message_id: createUuidV7(),
          content: "雨夜来信的署名怎么处理？"
        })
      );
      const result = CliReplyReceiptSchema.parse(
        await second.send({
          ...input,
          op: "director.reply",
          operation_id: createUuidV7(),
          turn_id: question.turn_id,
          executor: "codex",
          content: "等到守桥人现身再揭晓。"
        })
      );
      const { data } = z
        .object({ data: z.array(DirectorMessageResourceSchema).length(4) })
        .parse(await (await request.get("/api/v1/projects/" + project + "/director/messages")).json());
      assert.equal(data[0]?.id, result.assistant_message_id);
      assert.equal(data[0].reply_to_message_id, question.client_message_id);
      assert.equal(data[1]?.task_id, result.turn_id);
      assert.deepEqual(CliContextSchema.parse(await second.send({ op: "context" })), {
        question: "请帮我看看这个故事的开场。",
        basis_id: status.basis_id,
        materials: []
      });
      await denied(first);
      assert.equal(writes, 1);
      await button(page, "收回授权").click();
      await dialog.getByText(/已收回/u).waitFor();
      await denied(second);
      await button(page, "新增授权").click();
      await emptyQuestion(dialog, first.code);
      await dialog.getByLabel("目标章节").selectOption(fixture.chapter.id);
      assert.ok(await dialog.getByRole("checkbox", { name: "整章候选稿" }).isEnabled());
      await dialog.getByText(/允许阅读的材料 · 已选/u).click();
      const upperBox = dialog.getByRole("checkbox", { name: /第1卷.*第1章安排/u });
      const lowerBox = dialog.getByRole("checkbox", { name: /第2卷「下卷」.*第1章安排/u });
      await lowerBox.waitFor();
      await lowerBox.locator("../..").locator("summary").click();
      await dialog.getByText("下卷只写退潮。", { exact: true }).waitFor();
      await upperBox.check();
      assert.ok(await dialog.getByRole("checkbox", { name: "审阅意见" }).isDisabled());
      assert.ok(!(await lowerBox.isChecked()));
      await cleanShot(dialog, String(width) + "-volumes");
      await page.getByRole("checkbox", { name: "使用旧版本机前台", exact: true }).check();
      await button(page, "核对授权").click();
      await dialog.getByText(/助手能阅读以下版本，之后的修改不会自动分享/u).waitFor();
      await dialog.getByText(/第1卷.*第1章安排/u).waitFor();
      await dialog.getByText("预览本章安排", { exact: true }).click();
      await dialog.getByText("新的钟声响起", { exact: true }).waitFor();
      await dialog.getByText("第三人称", { exact: true }).waitFor();
      assert.doesNotMatch(await dialog.innerText(), /第2卷|下卷只写退潮/u);
      await cleanShot(dialog, String(width) + "-review");
      // 后端已经提交，浏览器却丢失回执。重试同一份已核对的内容应取回同一个授权。
      await page.route(
        env.web + grants,
        async (route) => {
          const committed = await route.fetch();
          assert.equal(committed.status(), 201);
          await committed.dispose();
          await route.abort("failed");
        },
        { times: 1 }
      );
      await button(page, "确认授权").click();
      await dialog.getByRole("alert").waitFor();
      const before = CliStatusSchema.parse(await first.send({ op: "status" }));
      const retried = page.waitForResponse(
        (r) => r.url() === env.web + grants && r.request().method() === "POST"
      );
      await button(page, "确认授权").click();
      assert.equal((await retried).status(), 201);
      assert.ok(keys[1] && keys[1] === keys[2]);
      await button(page, "收回授权").waitFor();
      const read = CliStatusSchema.parse(await first.send({ op: "status" }));
      assert.equal(before.grant_id, read.grant_id);
      assert.equal(read.project_id, project);
      assert.equal(read.chapter_id, fixture.chapter.id);
      assert.deepEqual(read.allow, []);
      assert.equal(read.director_chat, undefined);
      assert.deepEqual(read.materials, [
        { kind: "rule", id: fixture.rule.id, revision: fixture.rule.revision }
      ]);
      const contextResult = CliContextSchema.parse(await first.send({ op: "context" }));
      assert.equal(contextResult.basis_id, read.basis_id);
      assert.equal(contextResult.question, "请帮我看看这个故事的开场。");
      assert.deepEqual(contextResult.materials, [
        {
          ...read.materials[0],
          text: fixture.rule.detailed_outline,
          perspective: "third_person",
          ending: "新的钟声响起"
        }
      ]);
      assert.ok(Date.parse(read.expires_at) - Date.parse(read.created_at) <= 3600000);
      assert.equal(writes, 3);
      await page.reload();
      dialog = await open(page);
      await dialog.getByText(/第1章安排/u).waitFor();
      await cleanShot(dialog, String(width) + "-reopen");
      const response = await request.get("/api/v1/projects/" + other.id + "/cli-grants");
      z.object({ data: z.array(z.unknown()).length(0) }).parse(await response.json());
      z.object({ data: z.array(z.unknown()).length(0) }).parse(
        await (await peer.request.get(env.web + samePath)).json()
      );
      assert.equal((await peer.request.get(env.web + grants)).status(), 404);
      await button(page, "收回授权").click();
      await dialog
        .getByText(/已收回/u)
        .nth(1)
        .waitFor();
      await denied(first);
      await denied(second);
      await button(page, "新增授权").click();
      await emptyQuestion(dialog, first.code);
      await page.getByRole("checkbox", { name: "使用旧版本机前台", exact: true }).check();
      await button(page, "核对授权").click();
      await button(page, "确认授权").click();
      await dialog.getByText(/这个作品分享码已用过/u).waitFor();
      await denied(first);
      await button(page, "关闭").click();
      assert.equal(writes, 4);
    })
  );
  // 问题等待期间由真实站内入口先推进。冲突后旧问题可核对，但只能按新版本重提。
  await withTerminal(api, async ({ send, code }) => {
    const base = "projects/" + other.id + "/";
    const g = CliGrantSchema.parse(
      await post(base + "cli-grants", "cli.grant.create", {
        pair_code: code,
        question: "只讨论开头。",
        materials: [],
        allow: [],
        director_chat: true
      })
    );
    const command = {
      op: "director.chat",
      operation_id: createUuidV7(),
      basis_id: g.basis_id,
      expected_revision: 0,
      content: "开头先写哪一盏灯？",
      client_message_id: createUuidV7()
    };
    const waiting = CliChatReceiptSchema.parse(await send(command));
    const internal = DirectorMessageCreateResponseSchema.parse(
      await post(base + "director/messages", "director.message.create", {
        content: "这次先考虑叙事视角。",
        client_message_id: createUuidV7(),
        response_mode: "sync"
      })
    );
    assert.equal(internal.assistant_message.sequence, 2);
    assert.deepEqual(
      await send({
        op: "director.reply",
        turn_id: waiting.turn_id,
        operation_id: createUuidV7(),
        basis_id: g.basis_id,
        expected_revision: 0,
        content: "旧回复不应落库",
        executor: "codex"
      }),
      { error_code: "director.turn_superseded" }
    );
    assert.deepEqual(await send({ op: "receipt", operation_id: command.operation_id }), waiting);
    const status = CliStatusSchema.parse(await send({ op: "status" }));
    assert.equal(status.conversation_revision, 2);
    assert.equal(status.pending_turn_id, null);
    const resumed = CliChatReceiptSchema.parse(
      await send({
        ...command,
        expected_revision: 2,
        operation_id: createUuidV7(),
        client_message_id: createUuidV7()
      })
    );
    assert.notEqual(resumed.turn_id, waiting.turn_id);
    const history = z
      .object({ data: z.array(DirectorMessageResourceSchema).length(2) })
      .parse(await (await request.get("/api/v1/" + base + "director/messages")).json());
    assert.equal(history.data[0]?.id, internal.assistant_message.id);
  });
  // 先用隔离的模拟写作流程产生正式版本，再独立通过网页选取。读出的版本和字节必须与作者看到的一致。
  const traffic = observe(context, fixture.url);
  await page.getByRole("link", { name: /秋雨入城/u }).click();
  const saved = await generate(page, fixture, traffic);
  await page.goto("/projects/" + project + "/chapters");
  // 独立组合验证。一个工具已经获准，另一个停在确认页。跨标签退出必须同时切断两条路径。
  await withTerminal(api, async (active) => {
    const original = await open(page);
    await button(page, "新增授权").click();
    await emptyQuestion(original, active.code);
    await original.getByLabel("目标章节").selectOption(fixture.chapter.id);
    await original.getByText(/允许阅读的材料 · 已选/u).click();
    await original.getByRole("checkbox", { name: /秋雨入城 · 正式版/u }).check();
    await original.getByRole("checkbox", { name: "整章候选稿" }).check();
    await page.getByRole("checkbox", { name: "使用旧版本机前台", exact: true }).check();
    await button(page, "核对授权").click();
    await button(page, "确认授权").click();
    await button(page, "收回授权").waitFor();
    const live = CliStatusSchema.parse(await active.send({ op: "status" }));
    assert.equal(live.project_id, project);
    assert.equal(live.chapter_id, fixture.chapter.id);
    assert.deepEqual(live.allow, ["draft"]);
    const current = CliContextSchema.parse(await active.send({ op: "context" }));
    assert.equal(current.basis_id, live.basis_id);
    assert.equal(current.materials.length, 1);
    assert.ok(current.materials[0]?.text === saved.content_markdown && saved.content_markdown);
    assert.deepEqual(live.materials, [{ kind: "chapter", id: saved.id, revision: saved.revision }]);
    assert.equal((await request.get("/api/cli/v1/status", { maxRedirects: 0 })).status(), 404);
    await button(page, "关闭").click();
    await withTerminal(api, async (pending) => {
      const dialog = await open(page);
      await button(page, "新增授权").click();
      await emptyQuestion(dialog, pending.code);
      await page.getByRole("checkbox", { name: "使用旧版本机前台", exact: true }).check();
      await button(page, "核对授权").click();
      await dialog.getByText("当前授权给外部助手", { exact: true }).waitFor();
      await button(page, "交给 外部助手").waitFor();
      assert.equal(await button(page, "确认授权").count(), 0);
      const tab = await context.newPage();
      await tab.goto("/projects/" + project + "/chapters");
      const logout = tab.waitForResponse((r) => new URL(r.url()).pathname === "/api/auth/logout");
      await button(tab, "退出登录").click();
      assert.ok((await logout).ok());
      await dialog.waitFor({ state: "hidden" });
      assert.equal(writes, 5);
      await denied(active);
      await denied(pending);
      const login = await request.post(peerApi + "/api/auth/dev-login", {
        data: {
          email: env.credentials.email.replace("chapters-", "other-"),
          password: z.uuid().parse(process.env["NM_PEER_PASSWORD"])
        },
        maxRedirects: 0
      });
      assert.equal(login.status(), 200);
      await page.goto("/projects/" + same.chapter.project_id + "/chapters");
      assert.equal(await (await open(page)).getByLabel("作品分享码").inputValue(), "");
      await denied(pending);
      await denied(active);
    });
  });
  assert.deepEqual(errors, []);
  console.log(
    "配对验收通过",
    width,
    "两本同名书、取消、换码、换账号、16 项上限、只读版本、丢回执、撤回和重开"
  );
}
await checkBrowsers(check);
