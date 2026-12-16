/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在同一部临时样书中仅更换线索，分别配对，由当前助手实际读稿、交回和重登核对。
 */

import assert from "node:assert/strict";
import { interactiveCli } from "../lib/cli-input-mode.mjs";
import { commands, type Foreground } from "../maestro/commands.ts";
import { lines } from "../maestro/input.ts";
import { checkBrowsers, api } from "./cli-browser.ts";
import { withTerminal } from "./cli-terminal.ts";
import { useSample } from "./cli-manuscript.ts";
import { authorize, revoke, viewProducts, checkSample, type Product } from "./cli-approval.ts";
import { writingPair, original, task, type LastRound } from "./cli-clues.ts";
import { takeWriting } from "./cli-writing.ts";

assert.ok(interactiveCli(["cli-m1", "--interactive"]));
const foreground: Foreground = {
  print(text) {
    console.log(text);
    return Promise.resolve();
  }
};
const stream = commands(lines(process.stdin), foreground);
const session = { stream, foreground };
// 浏览器会处理退出信号，单靠它关闭页面无法中止正等待下一行的前台输入。
const cancellation = new AbortController();
const signals = ["SIGTERM", "SIGINT", "SIGHUP"] as const;
function cancel() {
  cancellation.abort();
  process.stdin.destroy();
}
for (const signal of signals) process.on(signal, cancel);
try {
  await checkBrowsers(
    async (context) => {
      const page = await context.newPage();
      const errors: string[] = [];
      page.on("pageerror", (e) => errors.push(e.name));
      await useSample(context.request, "渡口手记", async (book) => {
        let prior: LastRound | undefined;
        const bases = new Set<string>(),
          grants = new Set<string>();
        const all: Product[] = [];
        for (const clue of writingPair()) {
          const revision = await book.save(original(clue));
          const initial = await book.audit();
          assert.equal(initial.results.length, all.length);
          assert.equal(initial.pending + initial.messages, 0);
          await page.goto("/projects/" + book.id + "/chapters");
          const products: Product[] = [];
          await withTerminal(
            api,
            async (t) => {
              const g = await authorize(page, book, t, task);
              assert.equal(g.materials[0]?.revision, revision);
              assert.ok(!bases.has(g.basis_id) && !grants.has(g.grant_id));
              bases.add(g.basis_id);
              grants.add(g.grant_id);
              console.log(
                prior ? "第二轮，同一部书已更换唯一线索并重新授权。" : "第一轮，请亲自阅读并作答。"
              );
              products.push(...(await takeWriting(session, t, g, clue, prior)));
              await checkSample(book, initial, products);
              await revoke(page);
            },
            "isolated"
          );
          await viewProducts(page, book, products, task);
          assert.ok((await book.draft()).draft_content_temp === original(clue));
          await checkSample(book, initial, products);
          assert.deepEqual(errors, []);
          all.push(...products);
          prior = { clue, answers: products.map((p) => ({ kind: p.receipt.kind, text: p.text })) };
          console.log(
            "已重登网页，逐字核对两份内容及来源，作者原稿、Git 版本不变，审核、平台用量和预留均为零。"
          );
        }
        assert.equal(new Set(all.map((p) => p.receipt.operation_id)).size, 4);
        assert.equal(new Set(all.map((p) => p.receipt.contribution_id)).size, 4);
        console.log("两轮交互演练完成，两次独立授权、四份回执。");
      });
    },
    [1440]
  );
} catch (error) {
  if (!cancellation.signal.aborted) throw error;
  console.error("演练已中断，本次验收未完成。");
  process.exitCode = 1;
} finally {
  for (const signal of signals) process.off(signal, cancel);
  await stream.return(undefined);
}
