/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：从网页登录或章节列表验证首次审核、同文重送与通过正式版时保留工作稿。
 */

import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { chromium, type Browser } from "playwright-core";
import postgres from "postgres";
import { createGiteaClient } from "../../packages/core/src/adapters/gitea/client.ts";
import { chapterEnvironment, observe, prepareChapter, capture } from "./chapter-fixture.ts";
import { verifyAdoptionJourney } from "./adoption-journey.ts";
import { verifyRevertedUndo } from "./adoption-revert.ts";
import { verifyProposals } from "./draft-proposals.ts";
import { verifyEditHistory } from "./edit-history.ts";
import { verifyHandwriting } from "./handwrite.ts";
import { checkPlanChoice } from "./plan-choice.ts";
import { createInWorkspace } from "./m1-workspace.ts";
import {
  approve,
  checkHistory,
  generate,
  keepWorkingDraft,
  publish,
  verifyAdoption
} from "./chapter-actions.ts";
import {
  checkPreservation,
  verifyChapter,
  verifyCommands,
  type ChapterEvidence
} from "./chapter-evidence.ts";

const env = chapterEnvironment(process.env);
const git = createGiteaClient(env.git);
const artifacts = await mkdtemp(join(tmpdir(), "nm-chapters-"));
console.log("本次章节验收目录", artifacts);
const sql = postgres(env.database, {
  max: 1,
  connect_timeout: 5,
  connection: { statement_timeout: 5000, default_transaction_read_only: true }
});
const scenarios =
  process.argv[2] === "handwrite"
    ? (["handwrite"] as const)
    : process.argv[2] === "m1"
      ? (["m1"] as const)
      : (["first", "resubmit", "retain"] as const);
type Scenario = (typeof scenarios)[number];

async function exercise(browser: Browser, scenario: Scenario, width: number): Promise<void> {
  const shots = join(artifacts, scenario);
  await mkdir(shots, { recursive: true });
  const context = await browser.newContext({
    baseURL: env.web,
    locale: "zh-CN",
    viewport: { width, height: width === 390 ? 844 : 960 }
  });
  context.setDefaultTimeout(30_000);
  try {
    const marker = await context.request.get("/nm-runtime-owner.txt", { maxRedirects: 0 });
    assert.equal(marker.status(), 200);
    assert.equal(await marker.text(), env.marker);
    const page = await context.newPage();
    const title = `夜行手记 ${scenario} ${width}`;
    if (scenario === "handwrite") {
      const facts = await verifyHandwriting(page, env, title, shots, sql, git);
      const history = await verifyEditHistory(await context.newPage(), title, shots, sql);
      const result = {
        scenario,
        width,
        browser: browser.version(),
        node: process.version,
        ...facts,
        history
      };
      await writeFile(join(shots, String(width) + "-facts.json"), JSON.stringify(result, null, 2) + "\n", {
        flag: "wx",
        mode: 0o600
      });
      console.log("手写验收通过", JSON.stringify(result));
      return;
    }
    const workspace = scenario === "m1" ? await createInWorkspace(page, env, title, shots, sql) : null;
    const fixture =
      workspace === null ? await prepareChapter(context.request, env, title) : workspace.fixture;
    const traffic = observe(context, fixture.url);
    if (!workspace) {
      await page.goto("/projects/" + fixture.chapter.project_id + "/chapters");
      await page.getByRole("link", { name: /秋雨入城/u }).click();
    }
    console.log("Writer 生成与自动审核");
    const first = await generate(page, fixture, traffic);
    const rounds = [first];
    const evidence: Record<string, ChapterEvidence> = {};
    const expected = ["generate"];
    const panel = page.getByRole("region", { name: "章节审核" });
    evidence["generated"] = await verifyChapter(sql, git, fixture, first, rounds);
    if (scenario === "first" || scenario === "m1") await capture(shots, "report", panel);
    let current = first;
    if (scenario === "resubmit") {
      current = await publish(page, fixture, traffic, first, "- 钟声惊动了旅人。\n- 雨中有人提灯而来。𠮷\n");
      expected.push("draft", "publish");
      traffic.check(expected);
      evidence["changed"] = await verifyChapter(sql, git, fixture, current, rounds);
      await capture(shots, "stale", panel);
    }
    if (scenario === "resubmit" || scenario === "retain") {
      // 一个场景复用 B，另一个仍在同一 A 上换报告。检查额外的提交和登记不能只比较文本。
      current = await publish(page, fixture, traffic, current);
      rounds.push(current);
      expected.push("draft", "publish");
      traffic.check(expected);
      evidence["resubmitted"] = await verifyChapter(sql, git, fixture, current, rounds);
    }
    const actor = scenario === "retain" ? await keepWorkingDraft(page, fixture, traffic, shots) : page;
    if (scenario === "retain") expected.push("draft");
    const ready = await fixture.read();
    assert.equal(ready.latest_review?.id, current.latest_review?.id);
    assert.equal(ready.revision, current.revision);
    assert.equal(ready.has_unpublished_draft, scenario === "retain");
    const draft = await fixture.draft();
    traffic.check(expected);
    const checkRetained = scenario === "retain" ? await checkPreservation(sql, actor, fixture) : null;
    console.log("作者明确通过与刷新回读");
    await approve(actor, traffic, ready, shots);
    expected.push("review-decisions");
    traffic.check(expected);
    const approved = await fixture.read();
    assert.equal(approved.status, "APPROVED");
    assert.equal(approved.revision, ready.revision + 1);
    assert.equal(approved.git_ref, ready.git_ref);
    assert.ok(approved.content_markdown === ready.content_markdown);
    assert.ok(isDeepStrictEqual(await fixture.draft(), draft), "决定前后云端草稿有变化");
    await checkRetained?.();
    evidence["approved"] = await verifyChapter(sql, git, fixture, approved, rounds);
    if (scenario === "retain") {
      await verifyAdoption(actor, fixture, traffic);
      expected.push("draft", "draft");
      evidence["continued"] = await verifyChapter(sql, git, fixture, await fixture.read(), rounds);
    }
    // 审核通过后刷新，页面已没有本地生成记录。正式版仍须可读，不能借用留存的工作稿。
    const start = traffic.reads.length;
    await actor.reload();
    const body = actor.getByRole("region", { name: "当前已保存正文" });
    await body.waitFor();
    assert.ok((await body.textContent()) === approved.content_markdown, "刷新后没有读到已通过的正式版");
    traffic.expectRead(actor, start, "metadata");
    traffic.expectRead(actor, start, "content");
    assert.equal(await actor.getByRole("button", { name: "准备审核决定" }).count(), 0);
    const direction = await checkHistory(actor, first, approved, () => {
      traffic.check(expected);
    });
    traffic.check(expected, direction);
    await verifyCommands(sql, fixture.chapter.project_id, traffic.writes);
    const undoAfterRevert =
      scenario === "resubmit"
        ? await verifyRevertedUndo(actor, fixture, env, shots, first, approved)
        : undefined;
    const journey = await workspace?.verify();
    if (workspace) {
      await checkPlanChoice(page, fixture, env, shots);
      // 前一本书已经核验完成。后面的重登不再让旧验证页跟随账号变化。
      await page.close();
    }
    const proposals = workspace
      ? await verifyProposals(await context.newPage(), env, title + " 的另稿", shots)
      : undefined;
    const choices = workspace
      ? await verifyAdoptionJourney(await context.newPage(), env, title + " 的选段", shots)
      : undefined;
    const result = {
      scenario,
      choices,
      undoAfterRevert,
      journey,
      proposals,
      width,
      browser: browser.version(),
      node: process.version,
      writes: expected,
      evidence
    };
    await writeFile(join(shots, String(width) + "-facts.json"), JSON.stringify(result, null, 2) + "\n", {
      flag: "wx",
      mode: 0o600
    });
    console.log("章节验收通过", JSON.stringify(result));
  } finally {
    await context.close();
  }
}

try {
  // 即使从脚本路径直接运行，也必须与本轮临时库、系统角色与实例归属标记一致。
  const [db] = await sql`SELECT current_database() AS name,current_user AS role,
    shobj_description(oid,'pg_database') AS marker FROM pg_database WHERE datname=current_database()`;
  const target = new URL(env.database);
  assert.ok(
    db?.["marker"] === env.marker && db["role"] === target.username && db["name"] === target.pathname.slice(1)
  );
  const browser = await chromium.launch({
    ...(env.chrome ? { executablePath: env.chrome } : { channel: "chrome" }),
    headless: true,
    args: ["--disable-background-networking"],
    // 中文文件名由浏览器进程编码，页面的 zh-CN 不能替代系统字符集。
    env: { HOME: process.env["HOME"] ?? tmpdir(), PATH: process.env["PATH"] ?? "", LANG: "C.UTF-8" }
  });
  try {
    for (const width of [1440, 390]) {
      for (const scenario of scenarios) {
        console.log("章节验收开始", scenario, width);
        await exercise(browser, scenario, width);
      }
    }
  } finally {
    await browser.close();
  }
} finally {
  await sql.end({ timeout: 3 });
}
