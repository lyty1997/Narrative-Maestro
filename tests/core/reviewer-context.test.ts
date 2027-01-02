/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证 Reviewer textual 上下文的冻结快照、空正文、段落证据与预算内连续切片。
 */

import { describe, expect, it } from "vitest";
import { fogHarbor, harbor } from "../helpers/fog-harbor.ts";

import { ContextSourceContractError, estimateLlmMessagesTokens } from "@narrative-maestro/core";
import { IDS, CHAPTER, sources, GIT_REF, request, orchestrator, CTX } from "../helpers/reviewer-sources.ts";

describe("ContextOrchestrator Reviewer textual", () => {
  it("120 章文本审核可同时定位交接和否认，拒绝把新版前情冒充冻结的旧版", async () => {
    const book = fogHarbor(IDS.project, IDS.volume);
    const current = book.at(-1);
    const prior = book.slice(-4, -1).reverse();
    const evidence = prior[2];
    if (!current || !evidence) throw Error("fixture");
    const chapter = {
      ...CHAPTER,
      chapterNumber: 120,
      title: current.title,
      filePath: "chapters/v01/ch120.md"
    };
    const value = sources({
      chapter,
      currentChapter: { ...current, chapterId: chapter.id, gitRef: GIT_REF },
      recentChapters: prior
    });
    const frozen = request({
      reviewerRecentChapterRefs: prior.map(({ chapterId, gitRef }) => ({ chapterId, gitRef }))
    });
    const assembled = await orchestrator(value).assemble(CTX, frozen);
    const snapshot = assembled.metadata.sourceSnapshot;
    if (snapshot.kind !== "reviewer_textual") throw Error("snapshot");
    expect(snapshot.evidenceParagraphRanges[evidence.chapterId]).toEqual([[1, 25]]);
    expect(snapshot.evidenceParagraphRanges[chapter.id]).toEqual([[1, 25]]);
    const prompt = assembled.messages.map((m) => m.content).join("\n");
    for (const text of [harbor.handover, harbor.knowledge, harbor.time, harbor.contradiction]) {
      expect(prompt).toContain("[P13] " + text);
    }
    expect(prompt).not.toContain(harbor.secret);
    const edited = {
      ...evidence,
      gitRef: "e".repeat(40),
      content: evidence.content.replace(harbor.handover, harbor.correction)
    };
    const updated = { ...value, recentChapters: [...prior.slice(0, 2), edited] };
    await expect(orchestrator(updated).assemble(CTX, frozen)).rejects.toBeInstanceOf(
      ContextSourceContractError
    );
  });
  it("只装配 textual 基线，以原生段落编号冻结当前章与最近三章证据范围", async () => {
    const assembled = await orchestrator(sources()).assemble(CTX, request());

    expect(assembled.messages.map((message) => message.role)).toEqual(["system", "user", "user", "user"]);
    expect(assembled.baseline.items.map((item) => item.kind)).toEqual([
      "review_basis",
      "recent_chapters",
      "current_chapter"
    ]);
    expect(assembled.extensions.items).toEqual([]);
    const snapshot = assembled.metadata.sourceSnapshot;
    if (snapshot.kind !== "reviewer_textual") throw new Error("Reviewer snapshot 缺失");
    expect(snapshot.reviewBasisHash).toMatch(/^[a-f0-9]{64}$/u);
    expect(snapshot).toEqual({
      kind: "reviewer_textual",
      autoReviewRequestId: IDS.request,
      chapterRevision: 7,
      gitRef: GIT_REF,
      ruleId: IDS.rule,
      ruleRevision: 3,
      authorIntentIds: [IDS.intent],
      reviewBasisHash: snapshot.reviewBasisHash,
      recentChapterRefs: [
        { chapterId: IDS.recent2, gitRef: "b".repeat(40) },
        { chapterId: IDS.recent1, gitRef: "c".repeat(40) }
      ],
      evidenceParagraphCounts: {
        [IDS.current]: 2,
        [IDS.recent1]: 1,
        [IDS.recent2]: 2
      },
      evidenceParagraphRanges: {
        [IDS.current]: [[1, 2]],
        [IDS.recent1]: [[1, 1]],
        [IDS.recent2]: [[1, 2]]
      },
      currentChapterSlice: {
        totalParagraphs: 2,
        firstParagraph: 1,
        lastParagraph: 2,
        nextCursor: null
      }
    });
    expect(assembled.metadata.itemsUnavailable).toEqual([
      { kind: "character_states", reason: "not_persisted" },
      { kind: "current_arc_summary", reason: "not_persisted" }
    ]);
    const prompt = assembled.messages.map((message) => message.content).join("\n");
    expect(prompt.indexOf("第一章正文。")).toBeLessThan(prompt.indexOf("第二章第一段。"));
    expect(prompt).toContain(`[P2] 她推开旧宅的门。`);
    expect(prompt).toContain(`chapter_id=${IDS.current}`);
    expect(prompt).toContain("冻结的旧细纲");
    expect(prompt).toContain("第一人称");
    expect(prompt).toContain("埋下钟声");
    expect(assembled.metadata.totalTokensUsed).toBeLessThanOrEqual(100_000);
  });

  it("预算不足时整章丢弃最近章，当前章完整可容纳时不切片", async () => {
    const requiredOnly = await orchestrator(sources({ recentChapters: [] })).assemble(
      CTX,
      request({ reviewerRecentChapterRefs: [] })
    );
    const assembled = await orchestrator(sources()).assemble(
      CTX,
      request({ inputBudgetTokens: requiredOnly.metadata.totalTokensUsed })
    );

    expect(assembled.messages.map((message) => message.role)).toEqual(["system", "user", "user"]);
    expect(assembled.metadata.itemsIncluded).toEqual(["review_basis", "current_chapter"]);
    expect(assembled.metadata.itemsDropped).toHaveLength(2);
    expect(assembled.metadata.itemsDropped.every((item) => item.startsWith("recent_chapters:"))).toBe(true);
    expect(assembled.metadata.sourceSnapshot).toMatchObject({
      evidenceParagraphCounts: { [IDS.current]: 2 },
      currentChapterSlice: { nextCursor: null }
    });
  });

  it("空白当前正文以显式 empty 输入参与审核，不伪装成来源契约损坏", async () => {
    const complete = sources({ recentChapters: [] });
    const current = complete.currentChapter;
    if (current === null) throw new Error("Reviewer 测试来源不完整");

    const assembled = await orchestrator(
      sources({ currentChapter: { ...current, content: " \r\n\t " }, recentChapters: [] })
    ).assemble(CTX, request({ reviewerRecentChapterRefs: [] }));

    expect(assembled.messages.at(-1)?.content).toContain("body_status=empty");
    expect(assembled.metadata.sourceSnapshot).toMatchObject({
      evidenceParagraphCounts: { [IDS.current]: 0 },
      evidenceParagraphRanges: { [IDS.current]: [] },
      currentChapterSlice: {
        totalParagraphs: 0,
        firstParagraph: null,
        lastParagraph: null,
        nextCursor: null
      }
    });
  });

  it("超预算当前章按字符连续切片，每片都不超预算且 cursor 严格前进", async () => {
    const complete = sources({ recentChapters: [] });
    const current = complete.currentChapter;
    if (current === null) throw new Error("Reviewer 测试来源不完整");
    const largeSources = sources({
      currentChapter: { ...current, content: "长".repeat(100_000) },
      recentChapters: []
    });
    const first = await orchestrator(largeSources).assemble(
      CTX,
      request({ inputBudgetTokens: 1_000, reviewerRecentChapterRefs: [] })
    );
    if (first.metadata.sourceSnapshot.kind !== "reviewer_textual") {
      throw new Error("Reviewer source snapshot 判别错误");
    }
    const firstCursor = first.metadata.sourceSnapshot.currentChapterSlice.nextCursor;
    expect(first.metadata.totalTokensUsed).toBeLessThanOrEqual(1_000);
    expect(firstCursor).not.toBeNull();
    if (firstCursor === null) throw new Error("超预算正文应产生 continuation cursor");

    const second = await orchestrator(largeSources).assemble(
      CTX,
      request({
        inputBudgetTokens: 1_000,
        reviewerTextualCursor: firstCursor,
        reviewerRecentChapterRefs: []
      })
    );
    if (second.metadata.sourceSnapshot.kind !== "reviewer_textual") {
      throw new Error("Reviewer source snapshot 判别错误");
    }
    const secondCursor = second.metadata.sourceSnapshot.currentChapterSlice.nextCursor;
    expect(second.metadata.totalTokensUsed).toBeLessThanOrEqual(1_000);
    expect(secondCursor?.charOffset ?? Number.MAX_SAFE_INTEGER).toBeGreaterThan(firstCursor.charOffset);
    expect(second.metadata.sourceSnapshot.evidenceParagraphRanges).toEqual({
      [IDS.current]: [[1, 1]]
    });
  });

  it("预算边界落在非 BMP 字符中间时回退 cursor，prompt 不产生孤立代理项", async () => {
    const complete = sources({ recentChapters: [] });
    const current = complete.currentChapter;
    if (current === null) throw new Error("Reviewer 测试来源不完整");
    const content = "😀".repeat(400);
    const emojiSources = sources({
      currentChapter: { ...current, content },
      recentChapters: []
    });
    const reviewer = orchestrator(emojiSources);
    const full = await reviewer.assemble(
      CTX,
      request({ inputBudgetTokens: 100_000, reviewerRecentChapterRefs: [] })
    );
    const system = full.messages[0];
    const basis = full.messages[1];
    const currentMessage = full.messages.at(-1);
    if (system === undefined || basis === undefined || currentMessage === undefined)
      throw new Error("Reviewer prompt 不完整");
    const header = currentMessage.content.split("\n").slice(0, 4);
    const tokensFor = (length: number): number =>
      estimateLlmMessagesTokens([
        system,
        basis,
        {
          role: "user",
          content: [...header, `[P1] [chars 1-${String(length)}] ${content.slice(0, length)}`].join("\n")
        }
      ]);
    let splitLength: number | undefined;
    for (let length = 1; length < content.length; length += 2) {
      if (tokensFor(length + 1) > tokensFor(length)) {
        splitLength = length;
        break;
      }
    }
    if (splitLength === undefined) throw new Error("未构造出 surrogate pair 预算边界");

    const sliced = await reviewer.assemble(
      CTX,
      request({ inputBudgetTokens: tokensFor(splitLength), reviewerRecentChapterRefs: [] })
    );
    if (sliced.metadata.sourceSnapshot.kind !== "reviewer_textual") {
      throw new Error("Reviewer source snapshot 判别错误");
    }
    expect(sliced.metadata.sourceSnapshot.currentChapterSlice.nextCursor?.charOffset).toBe(splitLength - 1);
    expect(sliced.messages.at(-1)?.content).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/u);
    expect(sliced.messages.at(-1)?.content).not.toMatch(/(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u);
  });

  it("来源没有兑现 revision/git_ref/身份或 recent 唯一性时 fail-loud", async () => {
    const complete = sources();
    const current = complete.currentChapter;
    const recent = complete.recentChapters[0];
    if (current === null || recent === undefined) throw new Error("Reviewer 测试来源不完整");
    const invalid = [
      sources({ chapter: { ...CHAPTER, revision: 8 } }),
      sources({ currentChapter: { ...current, gitRef: "d".repeat(40) } }),
      sources({ recentChapters: [recent, recent] })
    ];

    for (const value of invalid) {
      await expect(orchestrator(value).assemble(CTX, request())).rejects.toBeInstanceOf(
        ContextSourceContractError
      );
    }
  });
});
