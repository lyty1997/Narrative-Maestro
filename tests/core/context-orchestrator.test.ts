/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证 Writer 与 Director M1 上下文装配的确定性、锚点、预算与来源快照不变量。
 */

import { describe, expect, it } from "vitest";
import { fogHarbor, harbor } from "../helpers/fog-harbor.ts";

import {
  BudgetExceededError,
  ConflictDomainError,
  ContextSourceContractError,
  DomainError,
  createWriterContextSource,
  createContextOrchestrator
} from "@narrative-maestro/core";
import type {
  AssembleRequest,
  ContextOrchestrator,
  ContextSourcePort,
  DirectorContextSourcePort,
  DirectorContextSources,
  TenantContext,
  TenantDb,
  WriterContextSources
} from "@narrative-maestro/core";
import { LlmGateway, MockLlmProvider } from "@narrative-maestro/llm";
import type { LlmProviderRequest, MeteredLlmCallDeps, MeteringContext } from "@narrative-maestro/llm";

import { IDS as LLM_IDS, makeUsageTestStore, meteringDeps, providerResult } from "../llm/test-helpers.ts";

const IDS = {
  project: "00000000-0000-7000-8000-000000000001",
  volume: "00000000-0000-7000-8000-000000000002",
  rule: "00000000-0000-7000-8000-000000000003",
  chapter: "00000000-0000-7000-8000-000000000004",
  recent1: "00000000-0000-7000-8000-000000000005",
  recent2: "00000000-0000-7000-8000-000000000006",
  task1: "00000000-0000-7000-8000-000000000007",
  task2: "00000000-0000-7000-8000-000000000008",
  tenant: "00000000-0000-7000-8000-000000000010",
  user: "00000000-0000-7000-8000-000000000011",
  otherTenant: "00000000-0000-7000-8000-000000000012",
  otherUser: "00000000-0000-7000-8000-000000000013",
  conversation: "00000000-0000-7000-8000-000000000014",
  message1: "00000000-0000-7000-8000-000000000015",
  message2: "00000000-0000-7000-8000-000000000016",
  message3: "00000000-0000-7000-8000-000000000017",
  message4: "00000000-0000-7000-8000-000000000018",
  anchor: "00000000-0000-7000-8000-000000000019",
  directorTask1: "00000000-0000-7000-8000-000000000020",
  directorTask2: "00000000-0000-7000-8000-000000000021",
  directorTask3: "00000000-0000-7000-8000-000000000022"
} as const;

const NOW = new Date("2026-08-20T00:00:00.000Z");
const TENANT_CONTEXT: TenantContext = { tenantId: IDS.tenant, userId: IDS.user };

function fullSources(tenantId: string = IDS.tenant): WriterContextSources {
  return {
    project: {
      id: IDS.project,
      tenantId,
      title: "确定性项目",
      templateId: "xuanhuan",
      status: "WRITING",
      guidanceLevel: "balanced",
      autoAdvance: false,
      modelPreferences: {},
      styleConfig: {},
      monthlyCostLimitMicrounits: 10_000_000,
      currency: "CNY",
      gitRepoPath: `repos/${IDS.project}`,
      deletedAt: null,
      createdAt: NOW,
      updatedAt: NOW
    },
    volume: {
      id: IDS.volume,
      tenantId,
      projectId: IDS.project,
      volumeNumber: 1,
      title: "第一卷",
      goal: "主角找到失落的城门。",
      conflict: "旧盟友阻止调查。",
      climax: "城门在风暴中开启。",
      hook: "门后传来主角自己的声音。",
      chapterRange: "[1,100001)",
      relatedPlotlines: [],
      metadata: {},
      deletedAt: null,
      createdAt: NOW,
      updatedAt: NOW
    },
    rule: {
      id: IDS.rule,
      tenantId,
      projectId: IDS.project,
      volumeId: IDS.volume,
      chapterNumber: 3,
      detailedOutline: "主角进入档案室，发现城门记录被人为涂改。",
      writingConstraints: { tone: "克制", nested: { z: 2, a: 1 } },
      hookDesign: { ending: "听见自己的声音" },
      revision: 7,
      deletedAt: null,
      createdAt: NOW,
      updatedAt: NOW
    },
    chapter: {
      id: IDS.chapter,
      tenantId,
      projectId: IDS.project,
      volumeId: IDS.volume,
      chapterNumber: 3,
      filePath: "chapters/v01/ch003.md",
      title: "被抹去的记录",
      status: "DRAFTING",
      draftSubstate: null,
      gitRef: "c".repeat(40),
      currentVersionId: null,
      storyArcId: null,
      summary: null,
      draftContentTemp: null,
      draftRevision: 1,
      draftSessionId: null,
      draftUpdatedAt: null,
      draftBaseChapterRevision: null,
      draftBaseGitRef: null,
      revision: 11,
      deletedAt: null,
      createdAt: NOW,
      updatedAt: NOW
    },
    // 故意逆序：装配器应按“近章优先选取、正文顺序渲染”。
    recentChapters: [
      {
        chapterId: IDS.recent2,
        projectId: IDS.project,
        volumeId: IDS.volume,
        chapterNumber: 2,
        title: "风暴前夜",
        gitRef: "b".repeat(40),
        content: "第二章正文。"
      },
      {
        chapterId: IDS.recent1,
        projectId: IDS.project,
        volumeId: IDS.volume,
        chapterNumber: 1,
        title: "旧城来信",
        gitRef: "a".repeat(40),
        content: "第一章正文。"
      }
    ]
  };
}

function sourceReturning(value: Readonly<WriterContextSources>): ContextSourcePort {
  return { loadWriterContext: () => Promise.resolve(value) };
}

function serviceFor(
  value: Readonly<WriterContextSources>,
  createTaskId: () => string = () => IDS.task1
): ContextOrchestrator {
  return createContextOrchestrator({
    source: sourceReturning(value),
    createTaskId,
    toRuleConflictCurrent: (rule) => ({ id: rule.id, revision: rule.revision })
  });
}

function request(overrides: Partial<AssembleRequest> = {}): AssembleRequest {
  return {
    projectId: IDS.project,
    agent: "writer",
    taskKind: "writer_chapter_draft",
    chapterId: IDS.chapter,
    ruleId: IDS.rule,
    ruleRevision: 7,
    inputBudgetTokens: 100_000,
    ...overrides
  };
}

function withoutProvider(deps: Readonly<MeteredLlmCallDeps>): Omit<MeteredLlmCallDeps, "provider"> {
  // eslint-disable-next-line @typescript-eslint/no-unused-vars -- 排除 provider 以构造计量参数。
  const { provider: ignoredProvider, ...metering } = deps;
  return metering;
}

describe("ContextOrchestrator Writer M1", () => {
  it("120 章取材对照：同卷最近三章按引用读回，改版后旧交接不再出现，远期事实缺失可见", async () => {
    const sources = fullSources();
    if (!sources.rule || !sources.chapter || !sources.project) throw Error("fixture");
    const book = fogHarbor(IDS.project, IDS.volume);
    const archive = book.slice(0, -1);
    const chapter = { ...sources.chapter, chapterNumber: 120, filePath: "chapters/v01/ch120.md" };
    const rule = { ...sources.rule, chapterNumber: 120, detailedOutline: "核对最新一册日志。" };
    const reads: number[] = [];
    const tx = {
      projects: { findProjectById: () => sources.project },
      volumes: { findActiveById: () => sources.volume },
      chapters: {
        findChapterById: () => chapter,
        findRecentPublishedBefore: (q: { limit: number }) => {
          expect(q).toEqual({ projectId: IDS.project, volumeId: IDS.volume, chapterNumber: 120, limit: 3 });
          return archive
            .slice(-q.limit)
            .reverse()
            .map((r) => ({
              ...r,
              id: r.chapterId,
              filePath: "chapters/v01/ch" + String(r.chapterNumber) + ".md"
            }));
        }
      },
      rules: { findRuleById: () => rule },
      materials: { links: () => [] }
    } as unknown as TenantDb;
    const source = createWriterContextSource({
      withTenantTransaction: (ctx, fn) => {
        expect(ctx).toEqual(TENANT_CONTEXT);
        return fn(tx);
      },
      gitContentStore: {
        getFile: (repo, path, ref) => {
          expect(repo).toBe("repos/" + IDS.project);
          const row = archive.find((r) => r.gitRef === ref);
          if (!row) throw Error("unknown version");
          expect(path).toBe("chapters/v01/ch" + String(row.chapterNumber) + ".md");
          reads.push(row.chapterNumber);
          return Promise.resolve({ content: row.content, lastCommitSha: ref, blobSha: ref });
        },
        commitFile: () => Promise.reject(Error("read only"))
      }
    });
    const service = createContextOrchestrator({
      source,
      createTaskId: () => IDS.task1,
      toRuleConflictCurrent: () => ({})
    });
    const first = await service.assemble(TENANT_CONTEXT, request());
    const text = first.messages.map((m) => m.content).join("\n");
    expect(reads).toEqual([119, 118, 117]);
    expect(text).toContain(harbor.handover);
    expect(text.indexOf(harbor.handover)).toBeLessThan(text.indexOf(harbor.knowledge));
    expect(text.indexOf(harbor.knowledge)).toBeLessThan(text.indexOf(harbor.time));
    expect(text).not.toContain(harbor.contradiction);
    expect(archive[3]?.content).toContain(harbor.secret);
    expect(text).not.toContain(harbor.secret);
    expect(first.metadata.itemsUnavailable).toContainEqual({
      kind: "foreshadowing_states",
      reason: "not_persisted"
    });
    const original = archive[116];
    if (!original) throw Error("fixture");
    // 对照时只挪动藏处的揭示位置。相同文字进入近章后应当可见。
    const early = archive[3];
    if (!early) throw Error("fixture");
    archive[3] = { ...early, gitRef: "d".repeat(40), content: early.content.replace(harbor.secret, "") };
    archive[116] = {
      ...original,
      gitRef: "f".repeat(40),
      content: original.content + "\n\n" + harbor.secret
    };
    const moved = await service.assemble(TENANT_CONTEXT, request());
    expect(moved.messages.map((m) => m.content).join("\n")).toContain(harbor.secret);
    archive[3] = early;
    const corrected = {
      ...original,
      content: original.content.replace(harbor.handover, harbor.correction),
      gitRef: "e".repeat(40)
    };
    archive[116] = corrected;
    const second = await service.assemble(TENANT_CONTEXT, request());
    const changed = second.messages.map((m) => m.content).join("\n");
    expect(changed).toContain(harbor.correction);
    expect(changed).not.toContain(harbor.secret);
    expect(changed).not.toContain(harbor.handover);
    expect(second.baseline.items.find((item) => item.kind === "recent_chapters")?.sourceRefs[0]).toEqual({
      kind: "chapter_git",
      chapterId: original.chapterId,
      gitRef: corrected.gitRef
    });
  });
  it("同一来源两次产出字节级相同 messages/cache hashes，随机 task_id 与时间不进 prompt", async () => {
    const taskIds = [IDS.task1, IDS.task2];
    let index = 0;
    const service = serviceFor(fullSources(), () => {
      const taskId = taskIds[index];
      index += 1;
      if (taskId === undefined) throw new Error("unexpected task id request");
      return taskId;
    });

    const first = await service.assemble(TENANT_CONTEXT, request());
    const second = await service.assemble(TENANT_CONTEXT, request());

    expect(JSON.stringify(first.messages)).toBe(JSON.stringify(second.messages));
    expect(first.metadata.taskId).toBe(IDS.task1);
    expect(second.metadata.taskId).toBe(IDS.task2);
    expect(first.metadata.stablePrefixHash).toBe(second.metadata.stablePrefixHash);
    expect(first.metadata.dynamicSuffixHash).toBe(second.metadata.dynamicSuffixHash);
    expect(first.metadata.assemblyFingerprint).toBe(second.metadata.assemblyFingerprint);
    expect(JSON.stringify(first.messages)).not.toContain(IDS.task1);
    expect(JSON.stringify(first.messages)).not.toContain(IDS.task2);
    expect(JSON.stringify(first.messages)).not.toContain(NOW.toISOString());
    expect(first.messages.map((message) => message.role)).toEqual(["system", "user", "user", "user"]);
    expect(first.metadata.sourceSnapshot).toEqual({
      kind: "writer",
      chapterRevision: 11,
      ruleRevision: 7,
      baseGitRef: "c".repeat(40),
      reviewBasis: {
        v: 1,
        rule_id: IDS.rule,
        rule_revision: 7,
        detailed_outline: "主角进入档案室，发现城门记录被人为涂改。",
        writing_constraints: { tone: "克制", nested: { z: 2, a: 1 } },
        hook_design: { ending: "听见自己的声音" },
        author_intent_ids: []
      }
    });
    expect(first.metadata.itemsIncluded).toEqual([
      "volume_goal",
      "recent_chapters",
      "chapter_detailed_outline",
      "extension:writing_constraints",
      "extension:hook_design"
    ]);
    expect(first.metadata.itemsDropped).toEqual([]);
    expect(first.metadata.itemsUnavailable).toEqual([
      { kind: "related_plotlines", reason: "not_persisted" },
      { kind: "character_states", reason: "not_persisted" },
      { kind: "world_rules", reason: "not_persisted" },
      { kind: "current_arc_summary", reason: "not_persisted" },
      { kind: "foreshadowing_states", reason: "not_persisted" }
    ]);
    const prompt = first.messages.map((message) => message.content).join("\n");
    expect(prompt.indexOf("第一章正文。")).toBeLessThan(prompt.indexOf("第二章正文。"));
    expect(prompt.indexOf('"a": 1')).toBeLessThan(prompt.indexOf('"z": 2'));
    expect(first.metadata.totalTokensUsed).toBeLessThanOrEqual(first.metadata.inputBudgetTokens);
  });

  it("将 TenantContext 原样贯穿到 source port，且租户身份不进入 prompt/cache hashes", async () => {
    const seenContexts: TenantContext[] = [];
    const source: ContextSourcePort = {
      loadWriterContext(ctx) {
        seenContexts.push(ctx);
        return Promise.resolve(fullSources(ctx.tenantId));
      }
    };
    const service = createContextOrchestrator({
      source,
      createTaskId: () => IDS.task1,
      toRuleConflictCurrent: (rule) => ({ id: rule.id, revision: rule.revision })
    });
    const otherContext: TenantContext = {
      tenantId: IDS.otherTenant,
      userId: IDS.otherUser
    };

    const first = await service.assemble(TENANT_CONTEXT, request());
    const second = await service.assemble(otherContext, request());

    expect(seenContexts[0]).toBe(TENANT_CONTEXT);
    expect(seenContexts[1]).toBe(otherContext);
    expect(second.messages).toEqual(first.messages);
    expect(second.metadata.stablePrefixHash).toBe(first.metadata.stablePrefixHash);
    expect(second.metadata.dynamicSuffixHash).toBe(first.metadata.dynamicSuffixHash);
    expect(second.metadata.assemblyFingerprint).toBe(first.metadata.assemblyFingerprint);
    const messages = JSON.stringify(first.messages);
    expect(messages).not.toContain(IDS.tenant);
    expect(messages).not.toContain(IDS.user);
    expect(messages).not.toContain(IDS.otherTenant);
    expect(messages).not.toContain(IDS.otherUser);
  });

  it("只改变动态细纲时 stable prefix hash 保持不变，dynamic suffix hash 随内容变化", async () => {
    const beforeSources = fullSources();
    if (beforeSources.rule === null) throw new Error("fixture contract");
    const afterSources: WriterContextSources = {
      ...beforeSources,
      rule: {
        ...beforeSources.rule,
        detailedOutline: "主角进入地下档案室，并发现第二份互相矛盾的记录。",
        revision: 8
      }
    };

    const before = await serviceFor(beforeSources).assemble(TENANT_CONTEXT, request());
    const after = await serviceFor(afterSources).assemble(TENANT_CONTEXT, request({ ruleRevision: 8 }));

    expect(after.metadata.stablePrefixHash).toBe(before.metadata.stablePrefixHash);
    expect(after.metadata.dynamicSuffixHash).not.toBe(before.metadata.dynamicSuffixHash);
    expect(after.metadata.assemblyFingerprint).toBe(before.metadata.assemblyFingerprint);
  });

  it("空默认卷目标与空 extension 诚实记 missing_source；第一章 recent 记 not_applicable 且仍可装配", async () => {
    const full = fullSources();
    if (full.chapter === null || full.rule === null || full.volume === null) {
      throw new Error("fixture contract");
    }
    const sources: WriterContextSources = {
      ...full,
      chapter: { ...full.chapter, chapterNumber: 1, gitRef: null },
      rule: {
        ...full.rule,
        chapterNumber: 1,
        writingConstraints: {},
        hookDesign: {}
      },
      volume: { ...full.volume, goal: "", conflict: "  ", climax: "", hook: "" },
      recentChapters: []
    };

    const assembled = await serviceFor(sources).assemble(TENANT_CONTEXT, request());

    expect(assembled.metadata.itemsIncluded).toEqual(["chapter_detailed_outline"]);
    expect(assembled.metadata.itemsDropped).toEqual([]);
    expect(assembled.metadata.itemsUnavailable).toEqual([
      { kind: "volume_goal", reason: "missing_source" },
      { kind: "related_plotlines", reason: "not_persisted" },
      { kind: "character_states", reason: "not_persisted" },
      { kind: "world_rules", reason: "not_persisted" },
      { kind: "recent_chapters", reason: "not_applicable" },
      { kind: "current_arc_summary", reason: "not_persisted" },
      { kind: "foreshadowing_states", reason: "not_persisted" },
      { kind: "extension:writing_constraints", reason: "missing_source" },
      { kind: "extension:hook_design", reason: "missing_source" }
    ]);
    expect(assembled.messages).toHaveLength(2);
  });

  it("预算只裁剪真实可选项并逐项写 items_dropped，不把它们误记 unavailable", async () => {
    const full = fullSources();
    if (full.rule === null || full.volume === null) throw new Error("fixture contract");
    const requiredOnly: WriterContextSources = {
      ...full,
      volume: { ...full.volume, goal: "", conflict: "", climax: "", hook: "" },
      recentChapters: []
    };
    const minimum = await serviceFor(requiredOnly).assemble(TENANT_CONTEXT, request());

    const assembled = await serviceFor(full).assemble(
      TENANT_CONTEXT,
      request({ inputBudgetTokens: minimum.metadata.totalTokensUsed })
    );

    expect(assembled.metadata.itemsIncluded).toEqual([
      "chapter_detailed_outline",
      "extension:writing_constraints",
      "extension:hook_design"
    ]);
    expect(assembled.metadata.itemsDropped).toEqual([
      "volume_goal",
      `recent_chapters:2:${IDS.recent2}`,
      `recent_chapters:1:${IDS.recent1}`
    ]);
    expect(assembled.metadata.itemsUnavailable.map((item) => item.kind)).not.toContain("volume_goal");
    expect(assembled.metadata.itemsUnavailable.map((item) => item.kind)).not.toContain("recent_chapters");
    expect(assembled.metadata.totalTokensUsed).toBe(minimum.metadata.totalTokensUsed);
  });

  it("必需细纲消息超过输入预算时抛 BudgetExceededError，不截断细纲", async () => {
    await expect(
      serviceFor(fullSources()).assemble(TENANT_CONTEXT, request({ inputBudgetTokens: 1 }))
    ).rejects.toBeInstanceOf(BudgetExceededError);
  });

  it("预算仅够细纲却放不下约束或作者意图时失败，不得丢弃必需基线", async () => {
    const full = fullSources();
    if (full.rule === null || full.volume === null) throw new Error("fixture contract");
    const minimal = await serviceFor({
      ...full,
      rule: { ...full.rule, writingConstraints: {}, hookDesign: {} },
      volume: { ...full.volume, goal: "", conflict: "", climax: "", hook: "" },
      recentChapters: []
    }).assemble(TENANT_CONTEXT, request());
    await expect(
      serviceFor(full).assemble(
        TENANT_CONTEXT,
        request({ inputBudgetTokens: minimal.metadata.totalTokensUsed })
      )
    ).rejects.toBeInstanceOf(BudgetExceededError);
  });

  it("同任务恢复只使用冻结 Rule，当前 Rule 改动不能混入 prompt", async () => {
    const original = fullSources();
    if (original.rule === null) throw new Error("fixture contract");
    const first = await serviceFor(original).assemble(TENANT_CONTEXT, request());
    const snapshot = first.metadata.sourceSnapshot;
    if (snapshot.kind !== "writer") throw new Error("fixture contract");
    const updated: WriterContextSources = {
      ...original,
      rule: {
        ...original.rule,
        revision: 8,
        detailedOutline: "后来修改的细纲",
        writingConstraints: { tone: "后来修改的风格" },
        hookDesign: { ending: "后来修改的钩子" }
      }
    };
    const resumed = await serviceFor(updated).assemble(
      TENANT_CONTEXT,
      request({ writerBasis: snapshot.reviewBasis })
    );
    expect(resumed.metadata.sourceSnapshot).toEqual(snapshot);
    expect(resumed.messages).toEqual(first.messages);
    expect(JSON.stringify(resumed.messages)).not.toContain("后来修改");
    await expect(serviceFor(updated).assemble(TENANT_CONTEXT, request())).rejects.toMatchObject({
      code: "rule.revision_conflict"
    });
  });

  it("空细纲返回 project.minimum_structure_missing", async () => {
    const full = fullSources();
    if (full.rule === null) throw new Error("fixture contract");
    const outcome = serviceFor({ ...full, rule: { ...full.rule, detailedOutline: " \r\n " } }).assemble(
      TENANT_CONTEXT,
      request()
    );

    await expect(outcome).rejects.toMatchObject({
      code: "project.minimum_structure_missing",
      params: { project_id: IDS.project, chapter_id: IDS.chapter }
    });
  });

  it.each([
    [
      "缺 rule_id",
      () => {
        // eslint-disable-next-line @typescript-eslint/no-unused-vars -- 构造缺少 ruleId 的输入。
        const { ruleId: omitted, ...missingRuleId } = request();
        return missingRuleId;
      },
      "rule_id"
    ],
    [
      "缺 rule_revision",
      () => {
        // eslint-disable-next-line @typescript-eslint/no-unused-vars -- 构造缺少 ruleRevision 的输入。
        const { ruleRevision: omitted, ...missingRuleRevision } = request();
        return missingRuleRevision;
      },
      "rule_revision"
    ],
    ["非法 rule_revision", () => request({ ruleRevision: 0 }), "rule_revision"]
  ] as const)("%s 在调用 source port 前返回稳定输入错误", async (_name, makeRequest, field) => {
    let sourceCalls = 0;
    const service = createContextOrchestrator({
      source: {
        loadWriterContext: () => {
          sourceCalls += 1;
          return Promise.resolve(fullSources());
        }
      },
      toRuleConflictCurrent: () => ({})
    });

    await expect(service.assemble(TENANT_CONTEXT, makeRequest())).rejects.toMatchObject({
      code: "request.validation_failed",
      params: { field }
    });
    expect(sourceCalls).toBe(0);
  });

  it("Rule 归属不匹配返回 rule.not_found；revision 漂移返回带 current 的 rule.revision_conflict", async () => {
    const full = fullSources();
    if (full.rule === null) throw new Error("fixture contract");
    const wrongOwner = {
      ...full,
      rule: { ...full.rule, chapterNumber: full.rule.chapterNumber + 1 }
    };
    await expect(serviceFor(wrongOwner).assemble(TENANT_CONTEXT, request())).rejects.toMatchObject({
      code: "rule.not_found",
      params: { rule_id: IDS.rule }
    });
    await expect(
      serviceFor({ ...full, rule: null }).assemble(TENANT_CONTEXT, request())
    ).rejects.toMatchObject({
      code: "rule.not_found",
      params: { rule_id: IDS.rule }
    });

    const conflict = serviceFor({ ...full, rule: { ...full.rule, revision: 8 } }).assemble(
      TENANT_CONTEXT,
      request()
    );
    await expect(conflict).rejects.toBeInstanceOf(ConflictDomainError);
    await expect(conflict).rejects.toMatchObject({
      code: "rule.revision_conflict",
      current: { id: IDS.rule, revision: 8 },
      params: { rule_id: IDS.rule, expected_revision: 7, actual_revision: 8 }
    });
  });

  it("source port 的 Gitea 稳定失败原样上抛，不降级成空最近章节", async () => {
    const failure = new DomainError("gitea.unavailable", {
      idempotencyFinal: false,
      message: "读取最近章节失败"
    });
    const service = createContextOrchestrator({
      source: { loadWriterContext: () => Promise.reject(failure) },
      toRuleConflictCurrent: () => ({})
    });

    await expect(service.assemble(TENANT_CONTEXT, request())).rejects.toBe(failure);
  });

  it("空白 recent source 可选省略，混合来源仅装配非空正文", async () => {
    const full = fullSources();
    const blank = full.recentChapters[0];
    const nonempty = full.recentChapters[1];
    if (blank === undefined || nonempty === undefined) throw new Error("fixture contract");
    const sources: WriterContextSources = {
      ...full,
      recentChapters: [{ ...blank, content: " \r\n\t " }, nonempty]
    };

    const assembled = await serviceFor(sources).assemble(TENANT_CONTEXT, request());

    expect(assembled.metadata.itemsIncluded).toContain("recent_chapters");
    expect(assembled.metadata.itemsUnavailable).not.toContainEqual({
      kind: "recent_chapters",
      reason: "missing_source"
    });
    const recent = assembled.baseline.items.find((item) => item.kind === "recent_chapters");
    expect(recent?.sourceRefs).toEqual([
      { kind: "chapter_git", chapterId: nonempty.chapterId, gitRef: nonempty.gitRef }
    ]);
    const prompt = assembled.messages.map((message) => message.content).join("\n");
    expect(prompt).toContain(nonempty.content);
    expect(prompt).not.toContain(blank.title);
  });

  it("全部 recent source 均为空白时记 missing_source，不阻断装配", async () => {
    const full = fullSources();
    const sources: WriterContextSources = {
      ...full,
      recentChapters: full.recentChapters.map((source, index) => ({
        ...source,
        content: index === 0 ? "" : " \r\n\t "
      }))
    };

    const assembled = await serviceFor(sources).assemble(TENANT_CONTEXT, request());

    expect(assembled.metadata.itemsIncluded).not.toContain("recent_chapters");
    expect(assembled.metadata.itemsDropped).toEqual([]);
    expect(assembled.metadata.itemsUnavailable).toContainEqual({
      kind: "recent_chapters",
      reason: "missing_source"
    });
    expect(assembled.baseline.items.map((item) => item.kind)).not.toContain("recent_chapters");
    const prompt = assembled.messages.map((message) => message.content).join("\n");
    expect(prompt).not.toContain("最近章节正文");
  });

  it("recent source 的重复、归属、章号与 gitRef 契约仍 fail-loud，空正文不绕过校验", async () => {
    const full = fullSources();
    const first = full.recentChapters[0];
    const second = full.recentChapters[1];
    if (first === undefined || second === undefined) throw new Error("fixture contract");
    const blankFirst = { ...first, content: " " };
    const invalidCases: readonly WriterContextSources["recentChapters"][] = [
      [blankFirst, { ...second, chapterId: first.chapterId, content: "" }],
      [blankFirst, { ...second, chapterNumber: first.chapterNumber, content: "" }],
      [{ ...blankFirst, projectId: IDS.otherTenant }],
      [{ ...blankFirst, volumeId: IDS.otherTenant }],
      [{ ...blankFirst, chapterNumber: 3 }],
      [{ ...blankFirst, chapterNumber: 0 }],
      [{ ...blankFirst, gitRef: "" }]
    ];

    for (const recentChapters of invalidCases) {
      await expect(
        serviceFor({ ...full, recentChapters }).assemble(TENANT_CONTEXT, request())
      ).rejects.toBeInstanceOf(ContextSourceContractError);
    }
  });

  it("装配后的 messages 原引用进入 Gateway mock，输入预算不再误作 provider 输出上限", async () => {
    const assembled = await serviceFor(fullSources()).assemble(TENANT_CONTEXT, request());
    const providerRequests: Readonly<LlmProviderRequest>[] = [];
    const provider = new MockLlmProvider("mock", (input) => {
      providerRequests.push(input);
      return providerResult(input);
    });
    const store = makeUsageTestStore();
    const gateway = new LlmGateway({
      providers: new Map([[provider.providerId, provider]]),
      resolveRoute: () => ({
        providerId: provider.providerId,
        providerFamily: "mock",
        defaultModel: "mock-chat"
      }),
      contextWindowTokensByModel: { "mock-chat": 128_000 },
      metering: withoutProvider(
        meteringDeps(provider, store, {
          resolveChapterProjectId: (_ctx, chapterId) =>
            Promise.resolve(chapterId === IDS.chapter ? IDS.project : null)
        })
      ),
      createCallId: () => LLM_IDS.call1
    });
    const plan = gateway.planCall({ taskKind: "writer_chapter_draft" });
    const meterCtx: MeteringContext = {
      tenantId: LLM_IDS.tenant,
      userId: LLM_IDS.user,
      projectId: IDS.project,
      chapterId: IDS.chapter
    };

    await gateway.callStream(
      meterCtx,
      {
        taskId: assembled.metadata.taskId,
        taskKind: "writer_chapter_draft",
        messages: assembled.messages,
        inputTokensEstimate: assembled.metadata.totalTokensUsed,
        maxOutputTokens: plan.maxOutputTokens,
        traceId: LLM_IDS.trace
      },
      { onEvent: () => undefined }
    );

    const providerRequest = providerRequests[0];
    if (providerRequest === undefined) throw new Error("expected provider request");
    expect(providerRequest.messages).toBe(assembled.messages);
    expect(providerRequest.maxOutputTokens).toBe(plan.maxOutputTokens);
    expect(providerRequest.maxOutputTokens).not.toBe(assembled.metadata.inputBudgetTokens);
    expect(store.events).toHaveLength(1);
  });
});

function directorSources(overrides: Partial<DirectorContextSources> = {}): DirectorContextSources {
  const project = fullSources().project;
  if (project === null) throw new Error("fixture contract");
  const messages = [
    {
      id: IDS.message1,
      tenantId: IDS.tenant,
      projectId: IDS.project,
      conversationId: IDS.conversation,
      sequence: 1,
      role: "user" as const,
      content: "我想写一个失去王位的人。",
      taskId: IDS.directorTask1,
      replyToMessageId: null,
      createdAt: NOW
    },
    {
      id: IDS.message2,
      tenantId: IDS.tenant,
      projectId: IDS.project,
      conversationId: IDS.conversation,
      sequence: 2,
      role: "director" as const,
      content: "他失去王位时，也失去了什么更私人的东西？",
      taskId: IDS.directorTask1,
      replyToMessageId: IDS.message1,
      createdAt: NOW
    },
    {
      id: IDS.message3,
      tenantId: IDS.tenant,
      projectId: IDS.project,
      conversationId: IDS.conversation,
      sequence: 3,
      role: "user" as const,
      content: "他失去了唯一相信他的妹妹。",
      taskId: IDS.directorTask2,
      replyToMessageId: null,
      createdAt: NOW
    },
    {
      id: IDS.message4,
      tenantId: IDS.tenant,
      projectId: IDS.project,
      conversationId: IDS.conversation,
      sequence: 4,
      role: "director" as const,
      content: "那夺位可以只是外部目标，寻找妹妹才是情感主线。",
      taskId: IDS.directorTask2,
      replyToMessageId: IDS.message3,
      createdAt: NOW
    },
    {
      id: IDS.anchor,
      tenantId: IDS.tenant,
      projectId: IDS.project,
      conversationId: IDS.conversation,
      sequence: 5,
      role: "user" as const,
      content: "我希望妹妹其实已经站到了敌方。",
      taskId: IDS.directorTask3,
      replyToMessageId: null,
      createdAt: NOW
    }
  ];
  return {
    project: {
      ...project,
      status: "INSPIRATION",
      guidanceLevel: "balanced"
    },
    conversation: {
      id: IDS.conversation,
      tenantId: IDS.tenant,
      projectId: IDS.project,
      revision: 5,
      lastMessageId: IDS.anchor,
      contextSnapshot: {},
      deletedAt: null,
      createdAt: NOW,
      updatedAt: NOW
    },
    messages,
    ...overrides
  };
}

function directorServiceFor(sources: Readonly<DirectorContextSources>): ContextOrchestrator {
  const directorSource: DirectorContextSourcePort = {
    loadDirectorContext: () => Promise.resolve(sources)
  };
  return createContextOrchestrator({
    source: sourceReturning(fullSources()),
    directorSource,
    toRuleConflictCurrent: () => ({})
  });
}

function directorRequest(overrides: Partial<AssembleRequest> = {}): AssembleRequest {
  return {
    projectId: IDS.project,
    agent: "director",
    taskKind: "director_inspiration",
    conversationId: IDS.conversation,
    anchorMessageId: IDS.anchor,
    inputBudgetTokens: 16_000,
    taskId: IDS.directorTask3,
    ...overrides
  };
}

describe("ContextOrchestrator Director Inspiration M1", () => {
  it("只装配截至指定 user anchor 的稳定历史，并把 guidance 作为提示策略而非工具授权", async () => {
    const assembled = await directorServiceFor(directorSources()).assemble(TENANT_CONTEXT, directorRequest());

    expect(assembled.messages.map((message) => message.role)).toEqual([
      "system",
      "user",
      "assistant",
      "user",
      "assistant",
      "user"
    ]);
    expect(assembled.messages.at(-1)?.content).toBe("我希望妹妹其实已经站到了敌方。");
    expect(assembled.messages[0]?.content).toContain("guidance_level=balanced");
    expect(assembled.messages[0]?.content).toContain("不得执行或模拟 workflow.transition");
    expect(assembled.metadata.sourceSnapshot).toEqual({
      kind: "director_inspiration",
      conversationId: IDS.conversation,
      anchorMessageId: IDS.anchor,
      anchorSequence: 5
    });
    expect(assembled.baseline.items[1]?.sourceRefs).toEqual([
      {
        kind: "conversation",
        conversationId: IDS.conversation,
        anchorMessageId: IDS.anchor,
        anchorSequence: 5
      }
    ]);
  });

  it("预算裁剪以完整历史 task 为单位，永不拆开 user/director 配对或裁掉当前 anchor", async () => {
    const full = directorSources();
    const anchor = full.messages.at(-1);
    if (anchor === undefined || full.conversation === null) throw new Error("fixture contract");
    const onlyAnchor = directorSources({
      messages: [{ ...anchor, sequence: 1 }],
      conversation: { ...full.conversation, revision: 1 }
    });
    const minimum = await directorServiceFor(onlyAnchor).assemble(TENANT_CONTEXT, directorRequest());
    const assembled = await directorServiceFor(directorSources()).assemble(
      TENANT_CONTEXT,
      directorRequest({ inputBudgetTokens: minimum.metadata.totalTokensUsed })
    );

    expect(assembled.messages.map((message) => message.role)).toEqual(["system", "user"]);
    expect(assembled.messages.at(-1)?.content).toBe("我希望妹妹其实已经站到了敌方。");
    expect(new Set(assembled.metadata.itemsDropped)).toEqual(
      new Set([`conversation_task:${IDS.directorTask1}`, `conversation_task:${IDS.directorTask2}`])
    );
  });

  it("保留已失败 turn 的 user-only 历史组，不伪造 Director 回复或拒绝后续新意图", async () => {
    const full = directorSources();
    const failedUser = full.messages[0];
    const anchor = full.messages.at(-1);
    if (failedUser === undefined || anchor === undefined || full.conversation === null) {
      throw new Error("fixture contract");
    }
    const sources = directorSources({
      messages: [failedUser, { ...anchor, sequence: 2 }],
      conversation: { ...full.conversation, revision: 2 }
    });
    const assembled = await directorServiceFor(sources).assemble(TENANT_CONTEXT, directorRequest());

    expect(assembled.messages.map((message) => message.role)).toEqual(["system", "user", "user"]);
    expect(assembled.messages[1]?.content).toBe(failedUser.content);
    expect(assembled.messages.at(-1)?.content).toBe(anchor.content);
  });

  it("拒绝越过 anchor 的消息、错误 task anchor 与已离开 INSPIRATION 的项目", async () => {
    const full = directorSources();
    const first = full.messages[0];
    if (first === undefined) throw new Error("fixture contract");
    const later = {
      ...first,
      id: "00000000-0000-7000-8000-000000000023",
      sequence: 6,
      content: "anchor 之后的消息",
      taskId: "00000000-0000-7000-8000-000000000024"
    };
    await expect(
      directorServiceFor({ ...full, messages: [...full.messages, later] }).assemble(
        TENANT_CONTEXT,
        directorRequest()
      )
    ).rejects.toBeInstanceOf(ContextSourceContractError);
    await expect(
      directorServiceFor(full).assemble(TENANT_CONTEXT, directorRequest({ taskId: IDS.directorTask1 }))
    ).rejects.toBeInstanceOf(ContextSourceContractError);
    if (full.project === null) throw new Error("fixture contract");
    await expect(
      directorServiceFor({ ...full, project: { ...full.project, status: "OUTLINE" } }).assemble(
        TENANT_CONTEXT,
        directorRequest()
      )
    ).rejects.toMatchObject({ code: "project.invalid_transition" });
  });
});
