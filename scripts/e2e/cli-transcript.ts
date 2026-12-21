/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：对比前台回执、网页原主会话与临时库，核对问答顺序、逐字原文及子代理声明。
 */

import assert from "node:assert/strict";
import { cliExecutorLabel, SourcedDirectorHistorySchema } from "@narrative-maestro/shared";
import { z } from "zod";
import type { Page } from "playwright-core";
import type { SharedMessage } from "./cli-handoff.ts";
import type { SampleBook } from "./cli-manuscript.ts";
import { reenter } from "./cli-author.ts";

export async function transcript(page: Page, book: SampleBook, messages: SharedMessage[]) {
  await reenter(page);
  await page.goto("/projects/" + book.id + "/inspiration");
  const list = page.getByRole("list", { name: "按时间顺序排列的对话记录" });
  await list.getByRole("listitem").first().waitFor();
  const response = await page.request.get(book.path + "/director/messages?include_source=true");
  assert.equal(response.status(), 200);
  const h = z.object({ data: SourcedDirectorHistorySchema }).parse(await response.json()).data;
  assert.equal(h.conversation_revision, messages.length);
  const ordered = h.messages.toReversed();
  assert.equal(ordered.length, messages.length);
  const rows = list.getByRole("listitem");
  assert.equal(await rows.count(), messages.length);
  for (const [index, m] of messages.entries()) {
    const row = rows.nth(index);
    assert.equal(await row.getAttribute("data-message-id"), m.id);
    assert.equal(await row.getAttribute("data-role"), m.role);
    const line = ordered[index];
    assert.ok(
      line?.id === m.id &&
        line.content === m.content &&
        line.role === m.role &&
        line.sequence === m.sequence &&
        line.source === m.source &&
        line.executor === m.executor &&
        line.reply_to_message_id === m.reply_to_message_id,
      "网页和工具记录不同"
    );
    assert.ok((await row.locator("div").last().textContent()) === m.content, "网页未显示完整问答");
    const speaker =
      m.role === "user" ? "你" : m.source === "platform" ? "站内 Director" : cliExecutorLabel(m.executor);
    assert.equal(await row.locator("strong").textContent(), speaker);
  }
  await book.verifyConversation(messages);
}
