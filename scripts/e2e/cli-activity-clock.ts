/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：按同一偏移展示样书中的授权时间，过期、延长与操作重放仍由实际 API 判定。
 */

import assert from "node:assert/strict";
import type { BrowserContext, Page } from "playwright-core";
import { z } from "zod";
import {
  CLI_GRANT_ACTIVITY_PATH,
  CliGrantActivitySchema,
  CliGrantSchema,
  CliBoundGrantSchema,
  CliStatusSchema
} from "@narrative-maestro/shared";
import { button } from "./chapter-fixture.ts";
import { api, open } from "./cli-browser.ts";
import { useSample } from "./cli-manuscript.ts";
import { withTerminal } from "./cli-terminal.ts";

const pathOf = (r: { url(): string }) => new URL(r.url()).pathname;
const isActivity = (r: { url(): string }) => pathOf(r) === CLI_GRANT_ACTIVITY_PATH;
const list = z.looseObject({ data: z.array(CliBoundGrantSchema) });

async function source(page: Page, id: string, chapter: string) {
  await page.goto("/projects/" + id + "/chapters/" + chapter);
  await button(page, "继续编辑").click();
  const trust = button(page, "允许检查本机副本");
  const view = button(page, "查看源码");
  await trust.or(view).first().waitFor();
  if (await trust.isVisible()) await trust.click();
  await view.click();
  const field = page.getByRole("textbox", { name: "Markdown 源码" });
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
        let offset = 0;
        // 只有这个样书列表需要换算到浏览器的时间轴。保留真实状态、回执和所有 POST。
        await page.route(
          (url) => url.pathname === path,
          async (route) => {
            assert.equal(route.request().method(), "GET");
            assert.equal(route.request().headers()["x-maestro-version"], "2");
            const response = await route.fetch();
            const body = list.parse(await response.json());
            for (const row of body.data) {
              assert.equal(row.grant_id, current.grant_id);
              assert.equal(row.binding, null);
              row.created_at = new Date(Date.parse(row.created_at) + offset).toISOString();
              row.expires_at = new Date(Date.parse(row.expires_at) + offset).toISOString();
            }
            await route.fulfill({ response, json: body });
          }
        );
        const advance = async (minutes: number) => {
          await book.ageGrant(current.grant_id, minutes);
          offset += minutes * 60000;
          await page.clock.fastForward(minutes * 60000);
        };
        let writes = 0;
        page.on("request", (r) => {
          if (isActivity(r)) writes++;
        });
        const visible = page.waitForEvent("requestfinished", (r) => pathOf(r) === path);
        await page.evaluate(() => window.dispatchEvent(new Event("pageshow")));
        await visible;
        await advance(45);
        for (const minute of [45, 90, 135]) {
          const before = await read();
          const text = "雾渐渐散了。第" + String(minute) + "分钟。";
          const [saved, response] = await Promise.all([
            page.waitForResponse(
              (r) => pathOf(r) === book.url + "/draft" && r.request().method() === "PATCH"
            ),
            page.waitForResponse(isActivity),
            page.waitForEvent("requestfinished", (r) => pathOf(r) === path),
            field.fill(text)
          ]);
          assert.ok(response.ok() && saved.ok());
          // 编辑器收到 PATCH 后还要读回依据，再允许下一次保存。跳时前等写作端确认。
          await page.getByText(/草稿已保存到云端/u).waitFor();
          assert.ok((await book.draft()).draft_content_temp === text, "输入未自动保存");
          const after = await read();
          assert.ok(Date.parse(after.expires_at) - Date.parse(before.expires_at) > 44 * 60000);
          const request = response.request();
          const replay = await page.request.post(CLI_GRANT_ACTIVITY_PATH, {
            headers: {
              "X-CSRF-Token": z.string().parse(request.headers()["x-csrf-token"]),
              "Idempotency-Key": z.string().parse(request.headers()["idempotency-key"])
            },
            data: CliGrantActivitySchema.parse(request.postDataJSON())
          });
          assert.ok(replay.ok());
          assert.equal((await read()).expires_at, after.expires_at);
          console.log("授权年龄、上报、自动保存、原请求重放均已核对", width, minute);
          if (minute < 135) await advance(45);
        }
        assert.equal(writes, 3);
        await advance(1);
        const previous = await read();
        await page.route(
          (url) => url.pathname === CLI_GRANT_ACTIVITY_PATH,
          (route) => route.abort(),
          { times: 1 }
        );
        const lastLine = "后来，远处又下起雨来。";
        const [draft] = await Promise.all([
          page.waitForResponse((r) => pathOf(r) === book.url + "/draft" && r.request().method() === "PATCH"),
          page.waitForEvent("requestfailed", isActivity),
          field.fill(lastLine)
        ]);
        await page.getByText(/草稿已保存到云端/u).waitFor();
        assert.ok(draft.ok() && (await book.draft()).draft_content_temp === lastLine);
        assert.equal((await read()).expires_at, previous.expires_at);
        assert.equal(writes, 4);
        await advance(61);
        const ended = await t.send({ op: "status" });
        assert.deepEqual(ended, { error_code: "cli.grant_invalid" });
        const dialog = await open(page);
        await dialog.getByRole("heading", { name: /已自动收回/u }).waitFor();
        assert.equal(await button(page, "收回授权").count(), 0);
        assert.equal(writes, 4);
        console.log("样书 135 分钟三次写作，故障时仍自动保存，空闲 61 分钟收回，重放和查询不续期", width);
      },
      "isolated"
    );
    await page.close();
  });
}
