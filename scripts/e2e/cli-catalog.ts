/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：用真实前台验证单书查找及同名隔离，用隔离存量验证历史许可的分页、撤回和旧码失效。
 */

import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { CliStatusSchema, CliContextSchema, CliProjectSchema, createUuidV7 } from "@narrative-maestro/shared";
import { button, capture } from "./chapter-fixture.ts";
import { api, checkBrowsers } from "./cli-browser.ts";
import { author, createBook } from "./cli-author.ts";
import { revoke } from "./cli-approval.ts";
import { withTerminal } from "./cli-terminal.ts";
import { useSample } from "./cli-manuscript.ts";
import { catalogPage, historyDialog, previewSingle, rejectCatalog } from "./cli-catalog-check.ts";

const artifacts = await mkdtemp(join(tmpdir(), "nm-cli-catalog-"));
console.log("书目核对截图", artifacts);
const result = z.strictObject({ items: z.array(CliProjectSchema), next_cursor: z.string().nullable() });
const invalid = { error_code: "cli.grant_invalid" };
await checkBrowsers(async (context, peer, width) => {
  const title = "雨中灯火 · " + String(width);
  const twin = await author(peer.request, title, true);
  await useSample(context.request, title, async (book) => {
    const second = await createBook(book.post, "雨中灯火 · 续篇 " + String(width));
    const page = await context.newPage();
    const errors: string[] = [];
    page.on("pageerror", (e) => {
      errors.push(e.name);
    });
    const path = "/projects/" + book.id + "/chapters";
    const initial = await book.audit();
    await page.goto(path);
    await withTerminal(api, async ({ code, send }) => {
      await rejectCatalog(page.request, code, [book.id, second.id]);
      const question = "讨论开场。";
      const dialog = await previewSingle(page, code, question);
      await dialog.getByRole("heading", { name: title, exact: true }).waitFor();
      await dialog.getByText("仅供阅读。助手不能在书中回复或交稿。", { exact: true }).waitFor();
      await dialog.screenshot({
        path: join(artifacts, String(width) + "-preview.png"),
        animations: "disabled",
        mask: [dialog.getByText(/^作品分享码 /u)]
      });
      await button(page, "返回修改").click();
      const field = dialog.getByLabel("作品分享码");
      assert.ok((await field.inputValue()) === code);
      await field.fill("不完整");
      assert.equal(await field.getAttribute("aria-invalid"), "true");
      await dialog.getByText("作品分享码格式不对，请重新复制完整的作品分享码。").waitFor();
      await field.clear();
      assert.equal(await field.getAttribute("aria-describedby"), null);
      await button(page, "取消").click();
      await dialog.waitFor({ state: "hidden" });
      assert.deepEqual(await send({ op: "status" }), invalid);
      await previewSingle(page, code, question);
      const later = await createBook(book.post, "雨中灯火 · 隐藏 " + String(width));
      await button(page, "确认授权").click();
      await button(page, "收回授权").waitFor();
      await button(page, "关闭").click();
      const grant = CliStatusSchema.parse(await send({ op: "status" }));
      assert.equal(grant.project_id, book.id);
      const listed = result.parse(await send({ op: "project.list" }));
      const search = { op: "project.search", q: "雨中灯火", limit: 1 };
      assert.deepEqual(result.parse(await send(search)), listed);
      assert.equal(listed.next_cursor, null);
      const found = CliProjectSchema.parse(await send({ op: "project.show", project_id: book.id }));
      assert.equal(found.title, title);
      assert.equal(found.project_id, book.id);
      assert.deepEqual(listed.items, [found]);
      for (const project_id of [second.id, twin.project.id, later.id, createUuidV7()])
        assert.deepEqual(await send({ op: "project.show", project_id }), {
          error_code: "cli.resource_not_found"
        });
      const contextResult = CliContextSchema.parse(await send({ op: "context" }));
      assert.equal(contextResult.question, question);
      assert.deepEqual(contextResult.materials, []);
      const submit = {
        op: "submit",
        operation_id: createUuidV7(),
        basis_id: grant.basis_id,
        kind: "discussion",
        text: "不可落库"
      };
      assert.deepEqual(await send(submit), { error_code: "cli.scope_denied" });

      await withTerminal(api, async (old) => {
        // 第二份历史快照用于验证翻页。两份均不能取得作品清单，也不能转为单书。
        const historyId = await book.historicalCatalog(grant.grant_id, old.code, second.id);
        const otherId = await book.historicalCatalog(grant.grant_id, randomBytes(32).toString("base64url"));
        const first = await catalogPage(page.request);
        const cursor = first.page.next_cursor;
        assert.ok(cursor);
        const next = await catalogPage(page.request, cursor);
        const rows = [...first.data, ...next.data];
        assert.deepEqual(rows.map((r) => r.grant_id).sort(), [historyId, otherId].sort());
        assert.ok(rows.every((r) => r.state === "active"));
        assert.deepEqual(
          rows.find((r) => r.grant_id === historyId)?.project_ids.toSorted(),
          [book.id, second.id].sort()
        );
        for (const cmd of [
          { op: "status" },
          { op: "project.list" },
          search,
          { op: "project.show", project_id: book.id },
          { op: "context" },
          { ...submit, operation_id: createUuidV7() }
        ])
          assert.deepEqual(await old.send(cmd), invalid);
        await rejectCatalog(page.request, old.code, [book.id, second.id]);
        await page.goto("/projects/" + second.id + "/inspiration");
        const reused = await previewSingle(page, old.code, question);
        await button(page, "确认授权").click();
        await reused.getByText(/作品分享码已用过/u).waitFor();
        await button(page, "关闭").click();
        await page.goto("/projects");
        await page.reload();
        const history = await historyDialog(page);
        if (width === 390)
          await history
            .getByRole("heading", { name: /已收回/u })
            .first()
            .waitFor();
        const row = history
          .getByRole("article")
          .filter({ has: page.getByText(second.title, { exact: true }) });
        await row.getByText(title, { exact: true }).waitFor();
        await row.getByRole("heading", { name: /旧版记录/u }).waitFor();
        assert.ok(!(await history.innerText()).includes("隐藏"));
        await capture(artifacts, "scope", history);
        const [recalled] = await Promise.all([
          page.waitForResponse(
            (r) =>
              r.request().method() === "POST" &&
              new URL(r.url()).pathname === "/api/v1/cli-catalog-grants/" + historyId + "/revoke"
          ),
          row.getByRole("button", { name: "收回书目许可" }).click()
        ]);
        assert.equal(recalled.status(), 200);
        await row.getByRole("heading", { name: /已收回/u }).waitFor();
        await button(page, "收回书目许可").click();
        await button(page, "收回书目许可").waitFor({ state: "hidden" });
        await button(page, "关闭").click();
        const after = [
          ...(await catalogPage(page.request)).data,
          ...(await catalogPage(page.request, cursor)).data
        ];
        assert.deepEqual(
          after.map((r) => r.grant_id),
          rows.map((r) => r.grant_id)
        );
        assert.ok(after.every((r) => r.state === "revoked"));
        assert.deepEqual(await old.send({ ...search, cursor }), invalid);
        assert.deepEqual(await send({ op: "context" }), contextResult);
      });
      await page.goto(path);
      await revoke(page);
      assert.deepEqual(await send(search), invalid);
    });
    assert.deepEqual(await book.audit(), initial);
    assert.deepEqual(errors, []);
    console.log("书目验收通过", width, "旧入口拒发、单书查找、同名隔离、历史翻页、旧码拒绝、收回互不影响");
  });
});
