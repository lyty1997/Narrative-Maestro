/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证 Director 旁路固定锚点、只读边界与 side revision 的确定性 Context 装配。
 */

import { describe, expect, it } from "vitest";

import {
  ContextSourceContractError,
  createContextOrchestrator,
  directorAnchorSnapshotHash,
  type ConversationMessageRecord,
  type ConversationRecord,
  type DirectorSideThreadSnapshot,
  type ProjectRecord,
  type TenantContext
} from "@narrative-maestro/core";

const IDS = {
  tenant: "018f0000-0000-7000-8000-000000000001",
  user: "018f0000-0000-7000-8000-000000000002",
  project: "018f0000-0000-7000-8000-000000000003",
  conversation: "018f0000-0000-7000-8000-000000000004",
  mainUser: "018f0000-0000-7000-8000-000000000005",
  mainDirector: "018f0000-0000-7000-8000-000000000006",
  mainTask: "018f0000-0000-7000-8000-000000000007",
  side: "018f0000-0000-7000-8000-000000000008",
  sideUser: "018f0000-0000-7000-8000-000000000009",
  sideDirector: "018f0000-0000-7000-8000-00000000000a",
  sideTask: "018f0000-0000-7000-8000-00000000000b",
  owner: "018f0000-0000-7000-8000-00000000000c"
} as const;

const ctx: TenantContext = { tenantId: IDS.tenant, userId: IDS.user };
const createdAt = new Date("2026-08-24T00:00:00.000Z");

const project: ProjectRecord = {
  id: IDS.project,
  tenantId: IDS.tenant,
  title: "固定锚点项目",
  templateId: "xuanhuan",
  status: "OUTLINE",
  guidanceLevel: "balanced",
  autoAdvance: false,
  modelPreferences: {},
  styleConfig: {},
  monthlyCostLimitMicrounits: 0,
  currency: "CNY",
  gitRepoPath: "tenant/project",
  deletedAt: null,
  createdAt,
  updatedAt: createdAt
};

const conversation: ConversationRecord = {
  id: IDS.conversation,
  tenantId: IDS.tenant,
  projectId: IDS.project,
  revision: 3,
  lastMessageId: "018f0000-0000-7000-8000-000000000099",
  contextSnapshot: {},
  deletedAt: null,
  createdAt,
  updatedAt: createdAt
};

const mainMessages: readonly ConversationMessageRecord[] = [
  {
    id: IDS.mainUser,
    tenantId: IDS.tenant,
    projectId: IDS.project,
    conversationId: IDS.conversation,
    sequence: 1,
    role: "user",
    content: "第一阶段目标是潜入王都。",
    taskId: IDS.mainTask,
    replyToMessageId: null,
    createdAt
  },
  {
    id: IDS.mainDirector,
    tenantId: IDS.tenant,
    projectId: IDS.project,
    conversationId: IDS.conversation,
    sequence: 2,
    role: "director",
    content: "这个目标已作为讨论方向，但没有推进项目阶段。",
    taskId: IDS.mainTask,
    replyToMessageId: IDS.mainUser,
    createdAt: new Date("2026-08-24T00:00:01.000Z")
  }
];

function thread(overrides: Partial<DirectorSideThreadSnapshot> = {}): DirectorSideThreadSnapshot {
  return {
    id: IDS.side,
    tenantId: IDS.tenant,
    ownerUserId: IDS.user,
    projectId: IDS.project,
    conversationId: IDS.conversation,
    anchorMessageId: IDS.mainDirector,
    anchorSequence: 2,
    anchorSnapshotHash: directorAnchorSnapshotHash(mainMessages),
    revision: 0,
    status: "open",
    messages: [],
    activeTurn: {
      clientMessageId: IDS.sideUser,
      content: "这里的第一阶段目标具体是什么意思？",
      taskId: IDS.sideTask,
      directorMessageId: IDS.sideDirector,
      attemptNo: 1,
      ownerToken: IDS.owner,
      expectedRevision: 0,
      startedAt: createdAt
    },
    createdAt,
    hardExpiresAt: new Date("2026-08-24T02:00:00.000Z"),
    lastActivityAt: createdAt,
    expiresAt: new Date("2026-08-24T00:30:00.000Z"),
    ...overrides
  };
}

function orchestrator(
  sideThread = thread(),
  frozenMainMessages: readonly ConversationMessageRecord[] = mainMessages
) {
  return createContextOrchestrator({
    source: {
      loadWriterContext: () => Promise.reject(new Error("本测试不应装配 Writer"))
    },
    directorSideSource: {
      loadDirectorSideContext: () =>
        Promise.resolve({ project, conversation, mainMessages: frozenMainMessages, thread: sideThread })
    },
    toRuleConflictCurrent: () => ({})
  });
}

const request = {
  projectId: IDS.project,
  agent: "director" as const,
  taskKind: "director_side_query" as const,
  conversationId: IDS.conversation,
  anchorMessageId: IDS.mainDirector,
  sideThreadId: IDS.side,
  sideThreadRevision: 0,
  sideClientMessageId: IDS.sideUser,
  inputBudgetTokens: 20_000,
  taskId: IDS.sideTask
};

describe("Director side Context", () => {
  it("anchor snapshot hash 只包含固定六字段，不受 identity 与 created_at 影响", () => {
    const changedEnvelopeMetadata = mainMessages.map((message) => ({
      ...message,
      tenantId: IDS.user,
      projectId: IDS.side,
      conversationId: IDS.owner,
      createdAt: new Date(message.createdAt.getTime() + 86_400_000)
    }));
    const changedContent = mainMessages.map((message, index) =>
      index === 0 ? { ...message, content: `${message.content}（变化）` } : message
    );

    expect(directorAnchorSnapshotHash(changedEnvelopeMetadata)).toBe(
      directorAnchorSnapshotHash(mainMessages)
    );
    expect(directorAnchorSnapshotHash(changedContent)).not.toBe(directorAnchorSnapshotHash(mainMessages));
  });

  it("把主历史标成 reference，在硬边界后只执行当前旁路问题", async () => {
    const assembled = await orchestrator().assemble(ctx, request);
    expect(assembled.metadata.sourceSnapshot).toEqual({
      kind: "director_side_query",
      conversationId: IDS.conversation,
      anchorMessageId: IDS.mainDirector,
      anchorSequence: 2,
      anchorSnapshotHash: directorAnchorSnapshotHash(mainMessages),
      sideThreadId: IDS.side,
      sideThreadRevision: 0,
      sideClientMessageId: IDS.sideUser
    });
    expect(assembled.messages.map((message) => message.role)).toEqual([
      "system",
      "user",
      "assistant",
      "user",
      "user"
    ]);
    expect(assembled.messages[1]?.content).toBe("第一阶段目标是潜入王都。");
    expect(assembled.messages[2]?.content).toBe("这个目标已作为讨论方向，但没有推进项目阶段。");
    expect(assembled.messages[3]?.content).toContain("只读旁路边界");
    expect(assembled.messages.at(-1)?.content).toBe("这里的第一阶段目标具体是什么意思？");
    expect(assembled.messages[0]?.content).toContain("不得修改");
  });

  it("预算裁剪主参考时保留 anchor 的原生角色完整 task group", async () => {
    const priorTask = "018f0000-0000-7000-8000-000000000020";
    const mainUser = mainMessages[0];
    const mainDirector = mainMessages[1];
    if (mainUser === undefined || mainDirector === undefined) {
      throw new Error("测试主历史 fixture 缺少完整 task pair");
    }
    const frozenMainMessages: readonly ConversationMessageRecord[] = [
      {
        ...mainUser,
        id: "018f0000-0000-7000-8000-000000000021",
        sequence: 1,
        taskId: priorTask,
        content: "早期用户参考".repeat(1_000)
      },
      {
        ...mainDirector,
        id: "018f0000-0000-7000-8000-000000000022",
        sequence: 2,
        taskId: priorTask,
        replyToMessageId: "018f0000-0000-7000-8000-000000000021",
        content: "早期 Director 参考".repeat(1_000)
      },
      { ...mainUser, sequence: 3 },
      { ...mainDirector, sequence: 4 }
    ];
    const sideThread = thread({
      anchorSequence: 4,
      anchorSnapshotHash: directorAnchorSnapshotHash(frozenMainMessages)
    });
    const assembled = await orchestrator(sideThread, frozenMainMessages).assemble(ctx, {
      ...request,
      inputBudgetTokens: 1_000
    });

    expect(assembled.messages.map((message) => message.role)).toEqual([
      "system",
      "user",
      "assistant",
      "user",
      "user"
    ]);
    expect(assembled.messages[1]?.content).toBe(mainMessages[0]?.content);
    expect(assembled.messages[2]?.content).toBe(mainMessages[1]?.content);
    expect(assembled.metadata.itemsDropped).toContain(`main_task:${priorTask}`);
  });

  it("主线在 anchor 后继续追加时，同一冻结来源装配结果字节级不变", async () => {
    const first = await orchestrator().assemble(ctx, request);
    const advancedConversation = { ...conversation, revision: 20 };
    const secondOrchestrator = createContextOrchestrator({
      source: { loadWriterContext: () => Promise.reject(new Error("unused")) },
      directorSideSource: {
        loadDirectorSideContext: () =>
          Promise.resolve({
            project: { ...project, status: "WRITING" },
            conversation: advancedConversation,
            mainMessages,
            thread: thread()
          })
      },
      toRuleConflictCurrent: () => ({})
    });
    const second = await secondOrchestrator.assemble(ctx, request);
    expect(second.messages).toEqual(first.messages);
    expect(second.metadata.dynamicSuffixHash).toBe(first.metadata.dynamicSuffixHash);
    expect(second.metadata.sourceSnapshot).toEqual(first.metadata.sourceSnapshot);
  });

  it("anchor hash、side revision 或当前 task 任一漂移都 fail loud", async () => {
    await expect(
      orchestrator(thread({ anchorSnapshotHash: "f".repeat(64) })).assemble(ctx, request)
    ).rejects.toBeInstanceOf(ContextSourceContractError);
    await expect(orchestrator(thread({ revision: 1 })).assemble(ctx, request)).rejects.toBeInstanceOf(
      ContextSourceContractError
    );
    const activeTurn = thread().activeTurn;
    if (activeTurn === null) throw new Error("fixture active turn 不应为空");
    await expect(
      orchestrator(thread({ activeTurn: { ...activeTurn, taskId: IDS.mainTask } })).assemble(ctx, request)
    ).rejects.toBeInstanceOf(ContextSourceContractError);
  });
});
