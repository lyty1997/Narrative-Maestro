/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：使用真实 PostgreSQL 验证主会话唯一性、消息 exactly-once 与持久化 fencing。
 */

import { Buffer } from "node:buffer";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  buildSystemDb,
  buildTenantDb,
  createDbClient,
  createPgTransactions,
  loadDbPoolConfigFromEnv
} from "@narrative-maestro/core";
import type {
  ConversationRecord,
  DbClient,
  ProjectId,
  TenantContext,
  WithSystemTransaction,
  WithTenantTransaction
} from "@narrative-maestro/core";
import { createUuidV7 } from "@narrative-maestro/shared";

let client: DbClient;
let withTenantTransaction: WithTenantTransaction;
let withSystemTransaction: WithSystemTransaction;

beforeAll(async () => {
  client = await createDbClient(loadDbPoolConfigFromEnv(process.env));
  const tx = createPgTransactions({ client, buildTenantDb, buildSystemDb });
  withTenantTransaction = tx.withTenantTransaction;
  withSystemTransaction = tx.withSystemTransaction;
});

afterAll(async () => {
  await client.close();
});

async function seedTenant(): Promise<TenantContext> {
  const userId = createUuidV7();
  const tenantId = createUuidV7();
  await client.system`insert into users (id, email) values (${userId}, ${`${userId}@test.local`})`;
  await withSystemTransaction((db) =>
    db.tenants.insertTenantWithOwner({
      id: tenantId,
      name: `conversation-${tenantId.slice(0, 8)}`,
      ownerUserId: userId
    })
  );
  return { tenantId, userId };
}

async function seedProjectWithMain(
  ctx: TenantContext
): Promise<Readonly<{ projectId: ProjectId; conversation: ConversationRecord }>> {
  const projectId = createUuidV7();
  const conversationId = createUuidV7();
  return withTenantTransaction(ctx, async (db) => {
    await db.projects.insertProject({
      id: projectId,
      tenantId: ctx.tenantId,
      title: `project-${projectId}`,
      templateId: "xuanhuan",
      guidanceLevel: "balanced",
      autoAdvance: false,
      monthlyCostLimitMicrounits: 30_000_000,
      gitRepoPath: `repos/${projectId}`
    });
    const conversation = await db.conversations.insertMain({
      id: conversationId,
      tenantId: ctx.tenantId,
      projectId
    });
    return { projectId, conversation };
  });
}

function pgConstraintName(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const candidate = error as { constraint_name?: unknown; cause?: unknown };
  if (typeof candidate.constraint_name === "string") return candidate.constraint_name;
  return pgConstraintName(candidate.cause);
}

describe("#132 ConversationRepository 真 PG", () => {
  it("每项目只允许一个主 conversation，且 RLS 对另一租户隐藏", async () => {
    const owner = await seedTenant();
    const outsider = await seedTenant();
    const fixture = await seedProjectWithMain(owner);

    let duplicateError: unknown;
    try {
      await withTenantTransaction(owner, (db) =>
        db.conversations.insertMain({
          id: createUuidV7(),
          tenantId: owner.tenantId,
          projectId: fixture.projectId
        })
      );
    } catch (error) {
      duplicateError = error;
    }
    expect(pgConstraintName(duplicateError)).toBe("conversations_tenant_project_main_idx");

    await expect(
      withTenantTransaction(owner, (db) => db.conversations.findMainByProject(fixture.projectId))
    ).resolves.toMatchObject({ id: fixture.conversation.id, revision: 0, lastMessageId: null });
    await expect(
      withTenantTransaction(outsider, (db) => db.conversations.findMainByProject(fixture.projectId))
    ).resolves.toBeNull();
  });

  it("user message 以 client ID 作主键，exact retry 复用，envelope 不同则冲突且不改尾指针", async () => {
    const ctx = await seedTenant();
    const fixture = await seedProjectWithMain(ctx);
    const clientMessageId = createUuidV7();
    const taskId = createUuidV7();
    const input = {
      projectId: fixture.projectId,
      conversationId: fixture.conversation.id,
      clientMessageId,
      content: "一座被遗忘的浮空城。",
      taskId
    } as const;

    const first = await withTenantTransaction(ctx, (db) => db.conversations.appendUserMessage(input));
    expect(first).toMatchObject({
      kind: "appended",
      conversation: { revision: 1, lastMessageId: clientMessageId },
      message: {
        id: clientMessageId,
        sequence: 1,
        role: "user",
        taskId,
        replyToMessageId: null
      }
    });

    const replay = await withTenantTransaction(ctx, (db) => db.conversations.appendUserMessage(input));
    expect(replay).toMatchObject({ kind: "reused", message: { id: clientMessageId, sequence: 1 } });

    const conflict = await withTenantTransaction(ctx, (db) =>
      db.conversations.appendUserMessage({ ...input, content: "被篡改的另一条消息" })
    );
    expect(conflict).toEqual({ kind: "message_id_conflict" });

    const rows = await client.system<
      { revision: number; last_message_id: string | null; message_count: number }[]
    >`
      select c.revision, c.last_message_id, count(m.id)::int as message_count
      from conversations c
      left join conversation_messages m on m.conversation_id = c.id
      where c.id = ${fixture.conversation.id}
      group by c.id
    `;
    expect(rows).toEqual([{ revision: 1, last_message_id: clientMessageId, message_count: 1 }]);
  });

  it("Director 仅在 project + revision + last-message anchor 全部当前时追加，并按 task/reply 判成功配对", async () => {
    const ctx = await seedTenant();
    const fixture = await seedProjectWithMain(ctx);
    const userMessageId = createUuidV7();
    const directorMessageId = createUuidV7();
    const taskId = createUuidV7();
    const user = await withTenantTransaction(ctx, (db) =>
      db.conversations.appendUserMessage({
        projectId: fixture.projectId,
        conversationId: fixture.conversation.id,
        clientMessageId: userMessageId,
        content: "帮我把灵感展开。",
        taskId
      })
    );
    expect(user.kind).toBe("appended");

    const input = {
      projectId: fixture.projectId,
      conversationId: fixture.conversation.id,
      directorMessageId,
      content: "可以从城市为何坠落、谁仍在守护它两条线展开。",
      taskId,
      anchorMessageId: userMessageId,
      anchorSequence: 1
    } as const;
    const reply = await withTenantTransaction(ctx, (db) =>
      db.conversations.appendDirectorMessageIfCurrent(input)
    );
    expect(reply).toMatchObject({
      kind: "appended",
      conversation: { revision: 2, lastMessageId: directorMessageId },
      message: {
        id: directorMessageId,
        sequence: 2,
        role: "director",
        taskId,
        replyToMessageId: userMessageId
      }
    });
    await expect(
      withTenantTransaction(ctx, (db) =>
        db.conversations.hasSuccessfulPair(fixture.projectId, fixture.conversation.id)
      )
    ).resolves.toBe(true);

    const otherProject = await seedProjectWithMain(ctx);
    await expect(
      withTenantTransaction(ctx, (db) =>
        db.conversations.hasSuccessfulPair(otherProject.projectId, fixture.conversation.id)
      )
    ).resolves.toBe(false);

    const replay = await withTenantTransaction(ctx, (db) =>
      db.conversations.appendDirectorMessageIfCurrent(input)
    );
    expect(replay).toMatchObject({ kind: "reused", message: { id: directorMessageId } });
  });

  it("后到 user 使旧 Director anchor 失效；fence miss 不落迟到回复", async () => {
    const ctx = await seedTenant();
    const fixture = await seedProjectWithMain(ctx);
    const oldUserId = createUuidV7();
    const oldTaskId = createUuidV7();
    await withTenantTransaction(ctx, (db) =>
      db.conversations.appendUserMessage({
        projectId: fixture.projectId,
        conversationId: fixture.conversation.id,
        clientMessageId: oldUserId,
        content: "旧 turn",
        taskId: oldTaskId
      })
    );
    const newUserId = createUuidV7();
    await withTenantTransaction(ctx, (db) =>
      db.conversations.appendUserMessage({
        projectId: fixture.projectId,
        conversationId: fixture.conversation.id,
        clientMessageId: newUserId,
        content: "新 turn",
        taskId: createUuidV7()
      })
    );

    const late = await withTenantTransaction(ctx, (db) =>
      db.conversations.appendDirectorMessageIfCurrent({
        projectId: fixture.projectId,
        conversationId: fixture.conversation.id,
        directorMessageId: createUuidV7(),
        content: "迟到回复",
        taskId: oldTaskId,
        anchorMessageId: oldUserId,
        anchorSequence: 1
      })
    );
    expect(late).toEqual({ kind: "fence_miss" });

    const messages = await withTenantTransaction(ctx, (db) =>
      db.conversations.listMessages(fixture.projectId, fixture.conversation.id, { limit: 10 })
    );
    expect(messages.items.map((message) => message.id)).toEqual([newUserId, oldUserId]);
  });

  it("两个 Director holder 并发竞争同一 anchor 时仅一个回复提交", async () => {
    const ctx = await seedTenant();
    const fixture = await seedProjectWithMain(ctx);
    const userMessageId = createUuidV7();
    const taskId = createUuidV7();
    await withTenantTransaction(ctx, (db) =>
      db.conversations.appendUserMessage({
        projectId: fixture.projectId,
        conversationId: fixture.conversation.id,
        clientMessageId: userMessageId,
        content: "并发 anchor",
        taskId
      })
    );

    const attempts = [
      { directorMessageId: createUuidV7(), content: "holder-a" },
      { directorMessageId: createUuidV7(), content: "holder-b" }
    ] as const;
    const results = await Promise.all(
      attempts.map((attempt) =>
        withTenantTransaction(ctx, (db) =>
          db.conversations.appendDirectorMessageIfCurrent({
            projectId: fixture.projectId,
            conversationId: fixture.conversation.id,
            directorMessageId: attempt.directorMessageId,
            content: attempt.content,
            taskId,
            anchorMessageId: userMessageId,
            anchorSequence: 1
          })
        )
      )
    );
    expect(results.map((result) => result.kind).sort()).toEqual(["appended", "fence_miss"]);

    const messages = await withTenantTransaction(ctx, (db) =>
      db.conversations.listMessages(fixture.projectId, fixture.conversation.id, { limit: 10 })
    );
    expect(messages.items).toHaveLength(2);
    expect(messages.items.filter((message) => message.role === "director")).toHaveLength(1);
  });

  it("项目离开 INSPIRATION 后拒绝新 user 与旧 Director 落库", async () => {
    const ctx = await seedTenant();
    const fixture = await seedProjectWithMain(ctx);
    const userMessageId = createUuidV7();
    const taskId = createUuidV7();
    await withTenantTransaction(ctx, (db) =>
      db.conversations.appendUserMessage({
        projectId: fixture.projectId,
        conversationId: fixture.conversation.id,
        clientMessageId: userMessageId,
        content: "推进前消息",
        taskId
      })
    );
    await client.system`update projects set status = 'OUTLINE' where id = ${fixture.projectId}`;

    const lateReply = await withTenantTransaction(ctx, (db) =>
      db.conversations.appendDirectorMessageIfCurrent({
        projectId: fixture.projectId,
        conversationId: fixture.conversation.id,
        directorMessageId: createUuidV7(),
        content: "推进后迟到回复",
        taskId,
        anchorMessageId: userMessageId,
        anchorSequence: 1
      })
    );
    expect(lateReply).toEqual({ kind: "fence_miss" });

    const rejectedUserId = createUuidV7();
    const rejectedUser = await withTenantTransaction(ctx, (db) =>
      db.conversations.appendUserMessage({
        projectId: fixture.projectId,
        conversationId: fixture.conversation.id,
        clientMessageId: rejectedUserId,
        content: "推进后新消息",
        taskId: createUuidV7()
      })
    );
    expect(rejectedUser).toEqual({ kind: "stage_mismatch", status: "OUTLINE" });
    const stored = await client.system<{ id: string }[]>`
      select id from conversation_messages where id = ${rejectedUserId}
    `;
    expect(stored).toHaveLength(0);
  });

  it("列表 cursor 稳定，anchor 快照不受后到回复影响", async () => {
    const ctx = await seedTenant();
    const fixture = await seedProjectWithMain(ctx);
    const userMessageId = createUuidV7();
    const taskId = createUuidV7();
    await withTenantTransaction(ctx, (db) =>
      db.conversations.appendUserMessage({
        projectId: fixture.projectId,
        conversationId: fixture.conversation.id,
        clientMessageId: userMessageId,
        content: "anchor",
        taskId
      })
    );
    const beforeReply = await withTenantTransaction(ctx, (db) =>
      db.conversations.listMessagesThroughAnchor({
        projectId: fixture.projectId,
        conversationId: fixture.conversation.id,
        anchorMessageId: userMessageId
      })
    );
    expect(beforeReply.map((message) => message.id)).toEqual([userMessageId]);

    const directorMessageId = createUuidV7();
    await withTenantTransaction(ctx, (db) =>
      db.conversations.appendDirectorMessageIfCurrent({
        projectId: fixture.projectId,
        conversationId: fixture.conversation.id,
        directorMessageId,
        content: "reply",
        taskId,
        anchorMessageId: userMessageId,
        anchorSequence: 1
      })
    );
    const afterReply = await withTenantTransaction(ctx, (db) =>
      db.conversations.listMessagesThroughAnchor({
        projectId: fixture.projectId,
        conversationId: fixture.conversation.id,
        anchorMessageId: userMessageId
      })
    );
    expect(afterReply.map((message) => message.id)).toEqual([userMessageId]);

    const page1 = await withTenantTransaction(ctx, (db) =>
      db.conversations.listMessages(fixture.projectId, fixture.conversation.id, { limit: 1 })
    );
    expect(page1.items.map((message) => message.id)).toEqual([directorMessageId]);
    const cursor = page1.nextCursor;
    if (cursor === null) throw new Error("两条消息的第一页应返回 cursor");
    expect(JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"))).toEqual({
      v: 1,
      sort: "message_sequence_desc",
      sequence: 2,
      id: directorMessageId
    });
    const legacyCursor = Buffer.from(
      JSON.stringify({ v: 1, sort: "sequence_desc", sequence: 2, id: directorMessageId }),
      "utf8"
    ).toString("base64url");
    await expect(
      withTenantTransaction(ctx, (db) =>
        db.conversations.listMessages(fixture.projectId, fixture.conversation.id, {
          limit: 1,
          cursor: legacyCursor
        })
      )
    ).rejects.toMatchObject({ code: "request.invalid_cursor" });
    const page2 = await withTenantTransaction(ctx, (db) =>
      db.conversations.listMessages(fixture.projectId, fixture.conversation.id, {
        limit: 1,
        cursor
      })
    );
    expect(page2.items.map((message) => message.id)).toEqual([userMessageId]);

    const otherProject = await seedProjectWithMain(ctx);
    const crossProjectRead = await withTenantTransaction(ctx, (db) =>
      db.conversations.listMessages(otherProject.projectId, fixture.conversation.id, { limit: 10 })
    );
    expect(crossProjectRead.items).toEqual([]);
  });

  it("跨租户占用同一 client message ID 时返回冲突且不泄漏/破坏另一会话", async () => {
    const a = await seedTenant();
    const b = await seedTenant();
    const projectA = await seedProjectWithMain(a);
    const projectB = await seedProjectWithMain(b);
    const sharedMessageId = createUuidV7();
    await withTenantTransaction(a, (db) =>
      db.conversations.appendUserMessage({
        projectId: projectA.projectId,
        conversationId: projectA.conversation.id,
        clientMessageId: sharedMessageId,
        content: "A",
        taskId: createUuidV7()
      })
    );

    const conflict = await withTenantTransaction(b, (db) =>
      db.conversations.appendUserMessage({
        projectId: projectB.projectId,
        conversationId: projectB.conversation.id,
        clientMessageId: sharedMessageId,
        content: "B",
        taskId: createUuidV7()
      })
    );
    expect(conflict).toEqual({ kind: "message_id_conflict" });
    await expect(
      withTenantTransaction(b, (db) =>
        db.conversations.findMessageById(projectB.projectId, projectB.conversation.id, sharedMessageId)
      )
    ).resolves.toBeNull();
  });

  it("conversation_messages 对 system_role 也保持 append-only", async () => {
    const ctx = await seedTenant();
    const fixture = await seedProjectWithMain(ctx);
    const messageId = createUuidV7();
    await withTenantTransaction(ctx, (db) =>
      db.conversations.appendUserMessage({
        projectId: fixture.projectId,
        conversationId: fixture.conversation.id,
        clientMessageId: messageId,
        content: "不可变消息",
        taskId: createUuidV7()
      })
    );

    await expect(
      client.system`update conversation_messages set content = 'tampered' where id = ${messageId}`
    ).rejects.toThrow(/append-only/i);
    await expect(client.system`delete from conversation_messages where id = ${messageId}`).rejects.toThrow(
      /append-only/i
    );
  });
});
