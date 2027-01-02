/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：从真实终端选择亲自答题或专职 Director 接话，平台不启动外部助手。
 */

import assert from "node:assert/strict";
import { inTerminal } from "./cli-console.ts";
import { checkJourney } from "./cli-journey.ts";
import { checkDirector } from "./cli-director.ts";
import { checkBrowsers, api } from "./cli-browser.ts";
import { withTerminal } from "./cli-terminal.ts";
import { useSample } from "./cli-manuscript.ts";
import { authorize, revoke, viewProducts, checkSample, type Product } from "./cli-approval.ts";
import { writingPair, original, task, type LastRound } from "./cli-clues.ts";
import { takeWriting } from "./cli-writing.ts";

await inTerminal(async (session) => {
  const scenario = await session.prompt(
    "输入 1 亲自写稿，2 验证 Director 子代理接话，3 从单书授权和查书到交稿做跨端联验。输入 exit 停止。"
  );
  if (scenario === "3") return checkJourney(session);
  if (scenario === "2") return checkDirector(session);
  if (scenario !== "1") throw new Error("未选择演练场景。");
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
});
