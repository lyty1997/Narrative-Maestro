/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：核对浏览器时钟快进与连续写作不改变服务端授权截止，旧上报重放只返回未更新。
 */

import assert from "node:assert/strict";
import type { APIRequestContext, BrowserContext, Page } from "playwright-core";
import { z } from "zod";
import {
  CLI_GRANT_ACTIVITY_PATH,
  type CliGrantActivity,
  createUuidV7,
  CliGrantSchema,
  CliStatusSchema
} from "@narrative-maestro/shared";
import { button } from "./chapter-fixture.ts";
import { api, open } from "./cli-browser.ts";
import { useSample } from "./cli-manuscript.ts";
import { withTerminal } from "./cli-terminal.ts";

const pathOf = (r: { url(): string }) => new URL(r.url()).pathname;
const isActivity = (r: { url(): string }) => pathOf(r) === CLI_GRANT_ACTIVITY_PATH;
// 兼容上报用独立请求模拟旧客户端。当前页面正常操作不应自己发出任何上报。
export async function compatibilityActivity(request: APIRequestContext, data: CliGrantActivity) {
  const csrf = await request.get("/api/auth/csrf");
  const {
    data: { csrf_token }
  } = z.object({ data: z.object({ csrf_token: z.string().min(1) }) }).parse(await csrf.json());
  const headers = { "X-CSRF-Token": csrf_token, "Idempotency-Key": "cli.grant.activity:" + createUuidV7() };
  for (let attempt = 0; attempt < 2; attempt++) {
    const response = await request.post(CLI_GRANT_ACTIVITY_PATH, { headers, data, maxRedirects: 0 });
    assert.equal(response.status(), 200);
    z.object({ data: z.strictObject({ updated: z.literal(false) }) }).parse(await response.json());
  }
}

async function source(page: Page, id: string, chapter: string) {
  await page.goto("/projects/" + id + "/chapters/" + chapter);
  await button(page, "继续编辑").click();
  const trust = button(page, "允许检查本机副本");
  const view = button(page, "显示格式标记");
  await trust.or(view).first().waitFor();
  if (await trust.isVisible()) await trust.click();
  await view.click();
  const field = page.getByRole("textbox", { name: "正文与格式标记" });
  await field.waitFor();
  return field;
}

export async function longWriting(context: BrowserContext, width: number): Promise<void> {
  await useSample(context.request, "江雨初晴 · " + String(width), async (book) => {
    const page = await context.newPage();
    await book.save("雾很大。");
    const field = await source(page, book.id, book.chapterId);
    const path = book.path + "/cli-grants";
    await withTerminal(
      api,
      async (t) => {
        const current = CliGrantSchema.parse(
          await book.post(path, "cli.grant.create", {
            pair_code: t.code,
            question: "开头如何？",
            allow: ["discussion"],
            materials: []
          })
        );
        const read = async () => CliStatusSchema.parse(await t.send({ op: "status" }));
        assert.equal((await read()).grant_id, current.grant_id);
        let writes = 0;
        page.on("request", (r) => {
          if (isActivity(r)) writes++;
        });
        // 只推进浏览器。写作机仍使用自己的授权截止，页面不能凭本地时间续期。
        async function save(text: string) {
          const [saved] = await Promise.all([
            page.waitForResponse(
              (r) => pathOf(r) === book.url + "/draft" && r.request().method() === "PATCH"
            ),
            field.fill(text)
          ]);
          assert.ok(saved.ok());
          await page.getByText(/草稿已保存到作品/u).waitFor();
          assert.ok((await book.draft()).draft_content_temp === text, "输入未自动保存");
          assert.equal((await read()).expires_at, current.expires_at);
          assert.equal(writes, 0);
        }
        for (const minute of [45, 90, 135]) {
          await page.clock.fastForward(45 * 60000);
          await save("雾渐渐散了。第" + String(minute) + "分钟。");
          await compatibilityActivity(page.request, {
            scope: "project",
            project_id: book.id,
            grant_id: current.grant_id
          });
          assert.equal((await read()).expires_at, current.expires_at);
        }
        await page.route(
          (url) => url.pathname === CLI_GRANT_ACTIVITY_PATH,
          (route) => route.abort()
        );
        await page.clock.fastForward(60000);
        await save("后来，远处又下起雨来。");
        // 只在归属已核实的临时库中让这一份旧授权越过一小时，仍由写作机裁决。
        await book.ageGrant(current.grant_id, 61);
        const ended = await t.send({ op: "status" });
        assert.deepEqual(ended, { error_code: "cli.grant_invalid" });
        const dialog = await open(page);
        await dialog.getByRole("heading", { name: /已自动收回/u }).waitFor();
        assert.equal(await button(page, "收回授权").count(), 0);
        assert.equal(writes, 0);
        console.log("浏览器快进 135 分钟仍能自动保存，服务端到期后拒绝，旧上报、重放和查询均不续期", width);
      },
      "isolated"
    );
    await page.close();
  });
}
