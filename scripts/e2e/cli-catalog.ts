/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：同名样书分属两个作者，验证查找、另配单书、撤回、重开和旧游标的权限边界。
 */

import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { CliAccessSchema, CliContextSchema, CliProjectSchema, createUuidV7 } from "@narrative-maestro/shared";
import { button, capture, prepareChapter, prepareChapterInSession } from "./chapter-fixture.ts";
import { api, env, open, checkBrowsers } from "./cli-browser.ts";
import { withTerminal } from "./cli-terminal.ts";

const artifacts = await mkdtemp(join(tmpdir(), "nm-cli-catalog-"));
console.log("书目核对截图", artifacts);
const result = z.strictObject({ items: z.array(CliProjectSchema), next_cursor: z.string().nullable() });
await checkBrowsers(async (context, peer, width) => {
  const request = context.request;
  const marker = await request.get("/nm-runtime-owner.txt", { maxRedirects: 0 });
  assert.equal(marker.status(), 200);
  assert.equal(await marker.text(), env.marker);
  const title = "雨中灯火 · " + String(width);
  const twin = await prepareChapter(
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
  const first = await prepareChapter(request, env, title);
  const second = await prepareChapterInSession(request, "雨中灯火 · 续篇 " + String(width));
  const page = await context.newPage();
  const errors: string[] = [];
  page.on("pageerror", (e) => {
    errors.push(e.name);
  });
  await page.goto("/projects");
  await page.getByRole("form", { name: "创建作品" }).waitFor();
  const show = async () => {
    await button(page, "允许查找书名").click();
    const dialog = page.getByRole("dialog", { name: "允许查找书名" });
    await dialog.waitFor();
    return dialog;
  };
  await withTerminal(api, async ({ code, send }) => {
    const selectBooks = async () => {
      const dialog = await show();
      // 两次登录使用同一临时作者。手机端必须能看到桌面已收回的许可，并另选两本书。
      if (width === 390) {
        await dialog.getByText(/已收回/u).waitFor();
        await button(page, "新增书目许可").click();
      }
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
      await dialog.getByLabel("作品分享码").fill(code);
      assert.ok(await button(page, "核对书目").isDisabled());
      if (width === 390) {
        for (const label of [title, "雨中灯火 · 续篇 " + String(width)])
          await dialog.getByRole("checkbox", { name: label, exact: true }).check();
      } else await dialog.getByRole("checkbox", { name: /勾选当前全部/u }).check();
      await page.getByRole("checkbox", { name: "使用旧版本机前台", exact: true }).check();
      await button(page, "核对书目").click();
      return dialog;
    };
    let dialog = await selectBooks();
    await dialog.getByText(/允许助手找到这 2 本书/u).waitFor();
    assert.ok(!(await dialog.innerText()).includes(code));
    await capture(artifacts, "preview", dialog);
    await button(page, "返回修改").click();
    await button(page, "取消").click();
    if (width === 390) await button(page, "关闭").click();
    assert.deepEqual(await send({ op: "status" }), { error_code: "cli.grant_invalid" });
    dialog = await selectBooks();
    const later = await prepareChapterInSession(request, "雨中灯火 · 隐藏 " + String(width));
    await button(page, "确认允许查找").click();
    await button(page, "收回书目许可").waitFor();
    await capture(artifacts, "scope", dialog);
    assert.equal(CliAccessSchema.parse(await send({ op: "status" })).scope, "catalog");
    const listed = result.parse(await send({ op: "project.list" }));
    const expected = [first.chapter.project_id, second.chapter.project_id].sort();
    assert.deepEqual(listed.items.map((b) => b.project_id).sort(), expected);
    assert.equal(listed.next_cursor, null);
    const search = { op: "project.search", q: "雨中灯火", limit: 1 };
    const a = result.parse(await send(search));
    assert.ok(a.next_cursor);
    const b = result.parse(await send({ ...search, cursor: a.next_cursor }));
    assert.equal(b.next_cursor, null);
    assert.deepEqual([...a.items, ...b.items], listed.items);
    const found = CliProjectSchema.parse(
      await send({ op: "project.show", project_id: first.chapter.project_id })
    );
    assert.equal(found.title, title);
    assert.equal(found.project_id, first.chapter.project_id);
    for (const project_id of [twin.chapter.project_id, later.chapter.project_id, createUuidV7()])
      assert.deepEqual(await send({ op: "project.show", project_id }), {
        error_code: "cli.resource_not_found"
      });
    assert.deepEqual(await send({ op: "context" }), { error_code: "cli.scope_denied" });
    assert.deepEqual(
      await send({
        op: "submit",
        operation_id: createUuidV7(),
        basis_id: createUuidV7(),
        kind: "discussion",
        text: "不可落库"
      }),
      { error_code: "cli.scope_denied" }
    );
    await button(page, "关闭").click();
    await page.goto("/projects/" + found.project_id + "/chapters");
    const single = await open(page);
    await single.getByLabel("作品分享码").fill(code);
    await single.getByLabel("想请助手做什么").fill("讨论开场。");
    await page.getByRole("checkbox", { name: "使用旧版本机前台", exact: true }).check();
    await button(page, "核对授权").click();
    await button(page, "确认授权").click();
    await single.getByText(/作品分享码已用过/u).waitFor();
    await button(page, "返回修改").click();
    await withTerminal(api, async (terminal) => {
      await single.getByLabel("作品分享码").fill(terminal.code);
      await page.getByRole("checkbox", { name: "使用旧版本机前台", exact: true }).check();
      await button(page, "核对授权").click();
      await button(page, "确认授权").click();
      await button(page, "收回授权").waitFor();
      assert.equal(CliContextSchema.parse(await terminal.send({ op: "context" })).question, "讨论开场。");
      assert.deepEqual(
        result.parse(await terminal.send({ op: "project.list" })).items.map((i) => i.project_id),
        [first.chapter.project_id]
      );
      await button(page, "关闭").click();
      await page.goto("/projects");
      await page.reload();
      const history = await show();
      await button(page, "收回书目许可").click();
      await history
        .getByText(/已收回/u)
        .first()
        .waitFor();
      await button(page, "收回书目许可").waitFor({ state: "hidden" });
      assert.ok(!(await history.innerText()).includes("隐藏"));
      assert.deepEqual(await send({ ...search, cursor: a.next_cursor }), { error_code: "cli.grant_invalid" });
      assert.equal(CliContextSchema.parse(await terminal.send({ op: "context" })).question, "讨论开场。");
    });
  });
  assert.deepEqual(errors, []);
  console.log("书目验收通过", width, "先取消、选两本后新增、同名隔离、分页、新码选书、撤权后旧游标失效");
});
