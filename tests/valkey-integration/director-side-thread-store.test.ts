/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：使用真实 Valkey 验证 Director 旁路原子创建、幂等账本、发布 fencing、隔离与关闭清除。
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  createDirectorSideThreadStore,
  createDirectorSideTurnLeaseService,
  createValkeyClient,
  DirectorSideStoreContractError,
  loadValkeyConfigFromEnv,
  type DirectorSideMessageRecord,
  type DirectorSideThreadStore,
  type DirectorSideTurnLeaseService,
  type ValkeyClient,
  type ValkeyClientLogger
} from "@narrative-maestro/core";
import { createUuidV7 } from "@narrative-maestro/shared";

const silentLogger: ValkeyClientLogger = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined
};

let client: ValkeyClient;
let store: DirectorSideThreadStore;
let leases: DirectorSideTurnLeaseService;

beforeAll(async () => {
  client = await createValkeyClient(loadValkeyConfigFromEnv(process.env), { logger: silentLogger });
  store = createDirectorSideThreadStore({ client });
  leases = createDirectorSideTurnLeaseService({ client });
});

afterAll(async () => {
  await leases.close();
  await client.close();
});

function fixture() {
  const tenantId = createUuidV7();
  const ownerUserId = createUuidV7();
  const projectId = createUuidV7();
  const conversationId = createUuidV7();
  const sideThreadId = createUuidV7();
  const anchorMessageId = createUuidV7();
  const now = new Date();
  now.setMilliseconds(0);
  const identity = { tenantId, ownerUserId, projectId, conversationId, sideThreadId };
  return {
    identity,
    create: {
      ...identity,
      anchorMessageId,
      anchorSequence: 3,
      anchorSnapshotHash: "a".repeat(64),
      allowCreate: true,
      now
    }
  };
}

function after(base: Date, milliseconds: number): Date {
  return new Date(base.getTime() + milliseconds);
}

function minutesAfter(base: Date, minutes: number, seconds = 0): Date {
  return after(base, minutes * 60_000 + seconds * 1_000);
}

function integerReply(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) {
    throw new Error(`期望 Valkey integer reply，实际为 ${String(value)}`);
  }
  return value;
}

describe("真实 Valkey：Director side thread store", () => {
  it("幂等创建同一资源，并以 conversation open pointer 拒绝第二旁路及跨 owner 读取", async () => {
    const f = fixture();
    const created = await store.create(f.create);
    expect(created).toMatchObject({ kind: "created", thread: { revision: 0, messages: [] } });
    await expect(store.create(f.create)).resolves.toMatchObject({ kind: "replayed" });
    await expect(store.create({ ...f.create, allowCreate: false })).resolves.toMatchObject({
      kind: "replayed"
    });
    const blocked = fixture();
    await expect(store.create({ ...blocked.create, allowCreate: false })).resolves.toEqual({
      kind: "creation_blocked"
    });
    await expect(store.create({ ...f.create, anchorMessageId: createUuidV7() })).resolves.toEqual({
      kind: "id_conflict"
    });
    await expect(
      store.create({
        ...f.create,
        sideThreadId: createUuidV7(),
        anchorMessageId: createUuidV7()
      })
    ).resolves.toEqual({ kind: "already_open" });
    await expect(store.get({ ...f.identity, ownerUserId: createUuidV7() })).resolves.toEqual({
      kind: "not_found"
    });
    await store.closeThread({ ...f.identity, now: minutesAfter(f.create.now, 1) });
  });

  it("同一 logical message 只执行一次，精确重放旧 pair 且拒绝复用成功消息 ID", async () => {
    const f = fixture();
    const created = await store.create(f.create);
    if (created.kind !== "created") throw new Error("fixture create 应成功");
    const clientMessageId = createUuidV7();
    const taskId = createUuidV7();
    const directorMessageId = createUuidV7();
    const ownerToken = createUuidV7();
    const requestHash = "b".repeat(64);
    const begun = await store.beginAttempt({
      ...f.identity,
      clientMessageId,
      requestHash,
      content: "只解释第一阶段目标。",
      taskId,
      directorMessageId,
      ownerToken,
      expectedRevision: 0,
      now: minutesAfter(f.create.now, 1),
      hardExpiresAt: created.thread.hardExpiresAt
    });
    if (begun.kind !== "started") throw new Error(`begin 应成功：${begun.kind}`);
    await expect(store.inspectOperation({ ...f.identity, clientMessageId, requestHash })).resolves.toEqual({
      kind: "in_progress"
    });
    await expect(
      store.beginAttempt({
        ...f.identity,
        clientMessageId: createUuidV7(),
        requestHash: "c".repeat(64),
        content: "并发问题",
        taskId: createUuidV7(),
        directorMessageId: createUuidV7(),
        ownerToken: createUuidV7(),
        expectedRevision: 0,
        now: minutesAfter(f.create.now, 1, 1),
        hardExpiresAt: created.thread.hardExpiresAt
      })
    ).resolves.toEqual({ kind: "turn_in_progress" });

    const userMessage: DirectorSideMessageRecord = {
      id: clientMessageId,
      sequence: 1,
      role: "user",
      content: "只解释第一阶段目标。",
      clientMessageId,
      taskId,
      replyToMessageId: null,
      createdAt: minutesAfter(f.create.now, 1)
    };
    const assistantMessage: DirectorSideMessageRecord = {
      id: directorMessageId,
      sequence: 2,
      role: "director",
      content: "它是故事前段可验证的行动结果。",
      clientMessageId: null,
      taskId,
      replyToMessageId: clientMessageId,
      createdAt: minutesAfter(f.create.now, 1, 2)
    };
    const publication = {
      ...f.identity,
      lease: begun.lease,
      userMessage,
      assistantMessage
    };
    await expect(store.reconcilePublication(publication)).resolves.toEqual({ kind: "not_published" });
    const foreignLease = { ...begun.lease, ownerToken: createUuidV7() };
    await expect(
      store.publish({
        ...f.identity,
        lease: foreignLease,
        userMessage,
        assistantMessage,
        now: assistantMessage.createdAt
      })
    ).resolves.toEqual({ kind: "fence_miss" });
    await expect(
      store.publish({
        ...f.identity,
        lease: begun.lease,
        userMessage,
        assistantMessage: { ...assistantMessage, id: createUuidV7() },
        now: assistantMessage.createdAt
      })
    ).resolves.toEqual({ kind: "fence_miss" });
    const published = await store.publish({ ...publication, now: assistantMessage.createdAt });
    expect(published).toMatchObject({
      kind: "published",
      thread: { revision: 1 },
      userMessage: { id: clientMessageId, sequence: 1 },
      assistantMessage: { id: directorMessageId, sequence: 2 }
    });
    const collidingRequestHash = "f".repeat(64);
    await expect(
      store.inspectOperation({
        ...f.identity,
        clientMessageId: directorMessageId,
        requestHash: collidingRequestHash
      })
    ).resolves.toEqual({ kind: "message_id_conflict" });
    await expect(
      store.freezeBlocked({
        ...f.identity,
        clientMessageId: directorMessageId,
        requestHash: collidingRequestHash,
        failure: { errorCode: "content_safety.blocked", params: { source: "chat_input" } },
        now: minutesAfter(f.create.now, 1, 3),
        hardExpiresAt: created.thread.hardExpiresAt
      })
    ).resolves.toEqual({ kind: "message_id_conflict" });
    await expect(
      store.beginAttempt({
        ...f.identity,
        clientMessageId: directorMessageId,
        requestHash: collidingRequestHash,
        content: "不得把旧 Director message ID 复用为 client ID。",
        taskId: createUuidV7(),
        directorMessageId: createUuidV7(),
        ownerToken: createUuidV7(),
        expectedRevision: 1,
        now: minutesAfter(f.create.now, 1, 4),
        hardExpiresAt: created.thread.hardExpiresAt
      })
    ).resolves.toEqual({ kind: "message_id_conflict" });
    await expect(store.get(f.identity)).resolves.toMatchObject({
      kind: "found",
      thread: {
        revision: 1,
        activeTurn: null,
        messages: [{ id: clientMessageId }, { id: directorMessageId }]
      }
    });

    const nextClientMessageId = createUuidV7();
    const nextTaskId = createUuidV7();
    const nextDirectorMessageId = createUuidV7();
    const nextBegun = await store.beginAttempt({
      ...f.identity,
      clientMessageId: nextClientMessageId,
      requestHash: "e".repeat(64),
      content: "继续推进旁路线程。",
      taskId: nextTaskId,
      directorMessageId: nextDirectorMessageId,
      ownerToken: createUuidV7(),
      expectedRevision: 1,
      now: minutesAfter(f.create.now, 2),
      hardExpiresAt: created.thread.hardExpiresAt
    });
    if (nextBegun.kind !== "started") throw new Error(`第二次 begin 应成功：${nextBegun.kind}`);
    const nextPublished = await store.publish({
      ...f.identity,
      lease: nextBegun.lease,
      userMessage: {
        id: nextClientMessageId,
        sequence: 3,
        role: "user",
        content: "继续推进旁路线程。",
        clientMessageId: nextClientMessageId,
        taskId: nextTaskId,
        replyToMessageId: null,
        createdAt: minutesAfter(f.create.now, 2)
      },
      assistantMessage: {
        id: nextDirectorMessageId,
        sequence: 4,
        role: "director",
        content: "第二组回答。",
        clientMessageId: null,
        taskId: nextTaskId,
        replyToMessageId: nextClientMessageId,
        createdAt: minutesAfter(f.create.now, 2, 2)
      },
      now: minutesAfter(f.create.now, 2, 2)
    });
    if (nextPublished.kind !== "published") throw new Error("第二次 publish 应成功");
    const expiryAfterSecondPublish = nextPublished.thread.expiresAt;

    await expect(store.reconcilePublication(publication)).resolves.toMatchObject({
      kind: "published",
      thread: { revision: 2, expiresAt: expiryAfterSecondPublish },
      userMessage: { id: clientMessageId, sequence: 1 },
      assistantMessage: { id: directorMessageId, sequence: 2 }
    });
    await expect(
      store.publish({ ...publication, now: minutesAfter(f.create.now, 10) })
    ).resolves.toMatchObject({
      kind: "published",
      thread: { revision: 2, expiresAt: expiryAfterSecondPublish },
      userMessage: { id: clientMessageId, sequence: 1 },
      assistantMessage: { id: directorMessageId, sequence: 2 }
    });
    const afterReplay = await store.get(f.identity);
    expect(afterReplay).toMatchObject({
      kind: "found",
      thread: { revision: 2, expiresAt: expiryAfterSecondPublish, messages: [{}, {}, {}, {}] }
    });

    const mismatchedPublication = {
      ...publication,
      // 旧 service 补偿只比较 ID/task/content，created_at 漂移会被静默接受；Store 必须比较完整冻结 pair。
      assistantMessage: { ...assistantMessage, createdAt: minutesAfter(f.create.now, 1, 3) }
    };
    await expect(store.reconcilePublication(mismatchedPublication)).rejects.toBeInstanceOf(
      DirectorSideStoreContractError
    );
    await expect(
      store.publish({ ...mismatchedPublication, now: minutesAfter(f.create.now, 10) })
    ).rejects.toBeInstanceOf(DirectorSideStoreContractError);
    await expect(
      store.inspectOperation({ ...f.identity, clientMessageId, requestHash })
    ).resolves.toMatchObject({ kind: "succeeded", userMessage: { id: clientMessageId } });
    await expect(
      store.inspectOperation({ ...f.identity, clientMessageId, requestHash: "d".repeat(64) })
    ).resolves.toEqual({ kind: "message_id_conflict" });
    await store.closeThread({ ...f.identity, now: minutesAfter(f.create.now, 11) });
  });

  it("GET 在同一 Lua 快照识别已失租 active turn，并允许审计后原子转为 retryable", async () => {
    const f = fixture();
    const created = await store.create(f.create);
    if (created.kind !== "created") throw new Error("fixture create 应成功");
    const begun = await store.beginAttempt({
      ...f.identity,
      clientMessageId: createUuidV7(),
      requestHash: "9".repeat(64),
      content: "进程崩溃前已 claim 的问题",
      taskId: createUuidV7(),
      directorMessageId: createUuidV7(),
      ownerToken: createUuidV7(),
      expectedRevision: 0,
      now: minutesAfter(f.create.now, 1),
      hardExpiresAt: created.thread.hardExpiresAt
    });
    if (begun.kind !== "started") throw new Error("begin 应成功");

    await client.eval('return redis.call("DEL", KEYS[1])', [begun.lease.leaseKey], []);
    const orphaned = await store.get(f.identity);
    expect(orphaned).toMatchObject({
      kind: "orphaned",
      activeTurn: { taskId: begun.lease.taskId, ownerToken: begun.lease.ownerToken }
    });
    if (orphaned.kind !== "orphaned") throw new Error("失租 active turn 应被 GET 识别为 orphan");

    await expect(
      store.abandonAttempt({
        ...f.identity,
        activeTurn: orphaned.activeTurn,
        expiresAt: orphaned.thread.expiresAt
      })
    ).resolves.toEqual({ kind: "abandoned" });
    await expect(store.get(f.identity)).resolves.toMatchObject({
      kind: "found",
      thread: { activeTurn: null }
    });
    await expect(
      store.inspectOperation({
        ...f.identity,
        clientMessageId: orphaned.activeTurn.clientMessageId,
        requestHash: "9".repeat(64)
      })
    ).resolves.toMatchObject({ kind: "retryable" });
    await store.closeThread({ ...f.identity, now: minutesAfter(f.create.now, 2) });
  });

  it("同 ID operation 的成功重放与 hash conflict 优先于过期 revision fence", async () => {
    const f = fixture();
    const created = await store.create(f.create);
    if (created.kind !== "created") throw new Error("fixture create 应成功");
    const clientMessageId = createUuidV7();
    const directorMessageId = createUuidV7();
    const taskId = createUuidV7();
    const requestHash = "1".repeat(64);
    const content = "并发相同 ID 的旁路问题";
    const begun = await store.beginAttempt({
      ...f.identity,
      clientMessageId,
      requestHash,
      content,
      taskId,
      directorMessageId,
      ownerToken: createUuidV7(),
      expectedRevision: 0,
      now: minutesAfter(f.create.now, 1),
      hardExpiresAt: created.thread.hardExpiresAt
    });
    if (begun.kind !== "started") throw new Error("fixture begin 应成功");
    await expect(
      store.publish({
        ...f.identity,
        lease: begun.lease,
        userMessage: {
          id: clientMessageId,
          sequence: 1,
          role: "user",
          content,
          clientMessageId,
          taskId,
          replyToMessageId: null,
          createdAt: minutesAfter(f.create.now, 1)
        },
        assistantMessage: {
          id: directorMessageId,
          sequence: 2,
          role: "director",
          content: "并发回复已经发布。",
          clientMessageId: null,
          taskId,
          replyToMessageId: clientMessageId,
          createdAt: minutesAfter(f.create.now, 1, 1)
        },
        now: minutesAfter(f.create.now, 1, 1)
      })
    ).resolves.toMatchObject({ kind: "published", thread: { revision: 1 } });

    const staleBegin = {
      ...f.identity,
      clientMessageId,
      requestHash,
      content,
      taskId: createUuidV7(),
      directorMessageId: createUuidV7(),
      ownerToken: createUuidV7(),
      expectedRevision: 0,
      now: minutesAfter(f.create.now, 2),
      hardExpiresAt: created.thread.hardExpiresAt
    };
    await expect(store.beginAttempt(staleBegin)).resolves.toEqual({ kind: "already_succeeded" });
    await expect(store.beginAttempt({ ...staleBegin, requestHash: "2".repeat(64) })).resolves.toEqual({
      kind: "message_id_conflict"
    });
    await store.closeThread({ ...f.identity, now: minutesAfter(f.create.now, 3) });
  });

  it("begin/publish 跨越 hard TTL 返回 not-found，非法日期仍 fail loud", async () => {
    const f = fixture();
    const created = await store.create(f.create);
    if (created.kind !== "created") throw new Error("fixture create 应成功");
    const clientMessageId = createUuidV7();
    const taskId = createUuidV7();
    const directorMessageId = createUuidV7();
    const beginInput = {
      ...f.identity,
      clientMessageId,
      requestHash: "3".repeat(64),
      content: "跨越 hard TTL 的问题",
      taskId,
      directorMessageId,
      ownerToken: createUuidV7(),
      expectedRevision: 0,
      hardExpiresAt: created.thread.hardExpiresAt
    };
    await expect(store.beginAttempt({ ...beginInput, now: created.thread.hardExpiresAt })).resolves.toEqual({
      kind: "not_found"
    });
    await expect(store.beginAttempt({ ...beginInput, now: new Date(Number.NaN) })).rejects.toBeInstanceOf(
      DirectorSideStoreContractError
    );

    const begun = await store.beginAttempt({ ...beginInput, now: minutesAfter(f.create.now, 1) });
    if (begun.kind !== "started") throw new Error("未到 hard TTL 时 begin 应成功");
    const publishInput = {
      ...f.identity,
      lease: begun.lease,
      userMessage: {
        id: clientMessageId,
        sequence: 1,
        role: "user" as const,
        content: beginInput.content,
        clientMessageId,
        taskId,
        replyToMessageId: null,
        createdAt: minutesAfter(f.create.now, 1)
      },
      assistantMessage: {
        id: directorMessageId,
        sequence: 2,
        role: "director" as const,
        content: "迟到答案不得发布。",
        clientMessageId: null,
        taskId,
        replyToMessageId: clientMessageId,
        createdAt: created.thread.hardExpiresAt
      }
    };
    await expect(store.publish({ ...publishInput, now: created.thread.hardExpiresAt })).resolves.toEqual({
      kind: "not_found"
    });
    await expect(store.publish({ ...publishInput, now: new Date(Number.NaN) })).rejects.toBeInstanceOf(
      DirectorSideStoreContractError
    );
    await store.closeThread({ ...f.identity, now: minutesAfter(f.create.now, 2) });
  });

  it("显式关闭先清除正文与 lease，保留 tombstone 阻止同 ID 复活", async () => {
    const f = fixture();
    const created = await store.create(f.create);
    if (created.kind !== "created") throw new Error("fixture create 应成功");
    const begun = await store.beginAttempt({
      ...f.identity,
      clientMessageId: createUuidV7(),
      requestHash: "e".repeat(64),
      content: "不会持久化的正文",
      taskId: createUuidV7(),
      directorMessageId: createUuidV7(),
      ownerToken: createUuidV7(),
      expectedRevision: 0,
      now: minutesAfter(f.create.now, 1),
      hardExpiresAt: created.thread.hardExpiresAt
    });
    if (begun.kind !== "started") throw new Error("begin 应成功");
    await expect(leases.isOwner(begun.lease)).resolves.toBe(true);
    await expect(
      store.closeThread({ ...f.identity, now: minutesAfter(f.create.now, 1, 1) })
    ).resolves.toEqual({ closedOwnedThread: true });
    await expect(store.get(f.identity)).resolves.toEqual({ kind: "not_found" });
    await expect(leases.isOwner(begun.lease)).resolves.toBe(false);
    await expect(store.create(f.create)).resolves.toEqual({ kind: "not_found" });

    const raw = await client.eval(
      'return {redis.call("GET", KEYS[1]) or "", redis.call("GET", KEYS[2]) or ""}',
      [begun.lease.metaKey, begun.lease.stateKey],
      []
    );
    expect(raw).toEqual([expect.stringContaining('"status":"closed"'), ""]);
    expect(JSON.stringify(raw)).not.toContain("不会持久化的正文");
  });

  it("GET 不刷新 idle TTL，idle 到期与 Valkey 全量丢失后都只返回 not-found", async () => {
    const f = fixture();
    const created = await store.create(f.create);
    if (created.kind !== "created") throw new Error("fixture create 应成功");
    const stateKey = `nm:v1:director-side:state:${f.identity.tenantId}:${f.identity.sideThreadId}`;
    const metaKey = `nm:v1:director-side:meta:${f.identity.tenantId}:${f.identity.sideThreadId}`;
    const before = integerReply(await client.eval('return redis.call("PTTL", KEYS[1])', [stateKey], []));
    const hardTtl = integerReply(await client.eval('return redis.call("PTTL", KEYS[1])', [metaKey], []));
    expect(before).toBeGreaterThan(29 * 60 * 1_000);
    expect(before).toBeLessThanOrEqual(30 * 60 * 1_000);
    expect(hardTtl).toBeGreaterThan(before);
    expect(hardTtl).toBeLessThanOrEqual(2 * 60 * 60 * 1_000);

    await expect(store.get(f.identity)).resolves.toMatchObject({ kind: "found" });
    const after = integerReply(await client.eval('return redis.call("PTTL", KEYS[1])', [stateKey], []));
    expect(after).toBeLessThanOrEqual(before);
    expect(after).toBeGreaterThan(before - 2_000);

    await client.eval(
      'return redis.call("PEXPIREAT", KEYS[1], ARGV[1])',
      [stateKey],
      [String(Date.now() - 1)]
    );
    await expect(store.get(f.identity)).resolves.toEqual({ kind: "not_found" });
    await expect(store.create(f.create)).resolves.toEqual({ kind: "not_found" });
    await store.closeThread({ ...f.identity, now: minutesAfter(f.create.now, 1) });

    const lost = fixture();
    const lostCreated = await store.create(lost.create);
    if (lostCreated.kind !== "created") throw new Error("data-loss fixture create 应成功");
    const keys = [
      `nm:v1:director-side:meta:${lost.identity.tenantId}:${lost.identity.sideThreadId}`,
      `nm:v1:director-side:state:${lost.identity.tenantId}:${lost.identity.sideThreadId}`,
      `nm:v1:director-side:open:${lost.identity.tenantId}:${lost.identity.conversationId}`,
      `nm:v1:lease:director-side:${lost.identity.tenantId}:${lost.identity.sideThreadId}`
    ];
    await client.eval('return redis.call("DEL", KEYS[1], KEYS[2], KEYS[3], KEYS[4])', keys, []);
    await expect(store.get(lost.identity)).resolves.toEqual({ kind: "not_found" });
  });

  it("L1 blocked operation 只冻结失败，不刷新既有 idle deadline", async () => {
    const f = fixture();
    const created = await store.create(f.create);
    if (created.kind !== "created") throw new Error("fixture create 应成功");
    const stateKey = `nm:v1:director-side:state:${f.identity.tenantId}:${f.identity.sideThreadId}`;
    const openKey = `nm:v1:director-side:open:${f.identity.tenantId}:${f.identity.conversationId}`;
    const stateTtlBefore = integerReply(
      await client.eval('return redis.call("PTTL", KEYS[1])', [stateKey], [])
    );
    const openTtlBefore = integerReply(
      await client.eval('return redis.call("PTTL", KEYS[1])', [openKey], [])
    );

    await expect(
      store.freezeBlocked({
        ...f.identity,
        clientMessageId: createUuidV7(),
        requestHash: "8".repeat(64),
        failure: {
          errorCode: "content_safety.blocked",
          params: { source: "chat_input" }
        },
        now: minutesAfter(f.create.now, 29),
        hardExpiresAt: created.thread.hardExpiresAt
      })
    ).resolves.toEqual({ kind: "frozen" });

    const frozen = await store.get(f.identity);
    if (frozen.kind !== "found") throw new Error("freeze 后线程应仍在原 idle 窗口内");
    expect(frozen.thread.lastActivityAt).toEqual(created.thread.lastActivityAt);
    expect(frozen.thread.expiresAt).toEqual(created.thread.expiresAt);
    const stateTtlAfter = integerReply(
      await client.eval('return redis.call("PTTL", KEYS[1])', [stateKey], [])
    );
    const openTtlAfter = integerReply(await client.eval('return redis.call("PTTL", KEYS[1])', [openKey], []));
    expect(stateTtlAfter).toBeLessThanOrEqual(stateTtlBefore);
    expect(stateTtlAfter).toBeGreaterThan(stateTtlBefore - 2_000);
    expect(openTtlAfter).toBeLessThanOrEqual(openTtlBefore);
    expect(openTtlAfter).toBeGreaterThan(openTtlBefore - 2_000);
    await store.closeThread({ ...f.identity, now: minutesAfter(f.create.now, 29, 1) });
  });

  it("固定限制对第 9 个 logical message 与同 message 第 4 次 attempt fail loud", async () => {
    const logical = fixture();
    const logicalCreated = await store.create(logical.create);
    if (logicalCreated.kind !== "created") throw new Error("logical fixture create 应成功");
    for (let index = 0; index < 8; index += 1) {
      await expect(
        store.freezeBlocked({
          ...logical.identity,
          clientMessageId: createUuidV7(),
          requestHash: index.toString(16).padStart(64, "0"),
          failure: {
            errorCode: "content_safety.blocked",
            params: {
              source: "chat_input",
              severity: "warning",
              blocked_terms_count: 1
            },
            safetySource: "chat_input",
            blockedTerms: [
              {
                term: "测试词",
                category: "test",
                severity: "warning",
                positions: [{ start: 0, end: 3 }]
              }
            ]
          },
          now: minutesAfter(logical.create.now, index),
          hardExpiresAt: logicalCreated.thread.hardExpiresAt
        })
      ).resolves.toEqual({ kind: "frozen" });
    }
    await expect(
      store.freezeBlocked({
        ...logical.identity,
        clientMessageId: createUuidV7(),
        requestHash: "f".repeat(64),
        failure: { errorCode: "content_safety.blocked", params: {} },
        now: minutesAfter(logical.create.now, 10),
        hardExpiresAt: logicalCreated.thread.hardExpiresAt
      })
    ).resolves.toEqual({ kind: "limit_reached" });
    await store.closeThread({
      ...logical.identity,
      now: minutesAfter(logical.create.now, 11)
    });

    const attempts = fixture();
    const attemptsCreated = await store.create(attempts.create);
    if (attemptsCreated.kind !== "created") throw new Error("attempt fixture create 应成功");
    const clientMessageId = createUuidV7();
    const requestHash = "9".repeat(64);
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const begun = await store.beginAttempt({
        ...attempts.identity,
        clientMessageId,
        requestHash,
        content: "可重试问题",
        taskId: createUuidV7(),
        directorMessageId: createUuidV7(),
        ownerToken: createUuidV7(),
        expectedRevision: 0,
        now: minutesAfter(attempts.create.now, attempt),
        hardExpiresAt: attemptsCreated.thread.hardExpiresAt
      });
      if (begun.kind !== "started") throw new Error(`第 ${String(attempt)} 次 begin 应成功`);
      await expect(
        store.settleAttempt({
          ...attempts.identity,
          lease: begun.lease,
          final: false,
          failure: {
            errorCode: "llm.gateway_circuit_tripped",
            params: { gateway_error_code: "llm.provider_timeout" }
          }
        })
      ).resolves.toEqual({ kind: "settled" });
    }
    await expect(
      store.beginAttempt({
        ...attempts.identity,
        clientMessageId,
        requestHash,
        content: "可重试问题",
        taskId: createUuidV7(),
        directorMessageId: createUuidV7(),
        ownerToken: createUuidV7(),
        expectedRevision: 0,
        now: minutesAfter(attempts.create.now, 10),
        hardExpiresAt: attemptsCreated.thread.hardExpiresAt
      })
    ).resolves.toEqual({ kind: "limit_reached" });
    await store.closeThread({
      ...attempts.identity,
      now: minutesAfter(attempts.create.now, 11)
    });

    const pairs = fixture();
    const pairsCreated = await store.create(pairs.create);
    if (pairsCreated.kind !== "created") throw new Error("pair fixture create 应成功");
    for (let revision = 0; revision < 8; revision += 1) {
      const messageId = createUuidV7();
      const directorMessageId = createUuidV7();
      const taskId = createUuidV7();
      const timestamp = minutesAfter(pairs.create.now, revision);
      const begun = await store.beginAttempt({
        ...pairs.identity,
        clientMessageId: messageId,
        requestHash: (revision + 20).toString(16).padStart(64, "0"),
        content: `第 ${String(revision + 1)} 个问题`,
        taskId,
        directorMessageId,
        ownerToken: createUuidV7(),
        expectedRevision: revision,
        now: timestamp,
        hardExpiresAt: pairsCreated.thread.hardExpiresAt
      });
      if (begun.kind !== "started") throw new Error(`第 ${String(revision + 1)} 个 pair begin 失败`);
      const published = await store.publish({
        ...pairs.identity,
        lease: begun.lease,
        userMessage: {
          id: messageId,
          sequence: revision * 2 + 1,
          role: "user",
          content: `第 ${String(revision + 1)} 个问题`,
          clientMessageId: messageId,
          taskId,
          replyToMessageId: null,
          createdAt: timestamp
        },
        assistantMessage: {
          id: directorMessageId,
          sequence: revision * 2 + 2,
          role: "director",
          content: `第 ${String(revision + 1)} 个回答`,
          clientMessageId: null,
          taskId,
          replyToMessageId: messageId,
          createdAt: timestamp
        },
        now: timestamp
      });
      expect(published).toMatchObject({ kind: "published", thread: { revision: revision + 1 } });
    }
    await expect(
      store.beginAttempt({
        ...pairs.identity,
        clientMessageId: createUuidV7(),
        requestHash: "8".repeat(64),
        content: "第九个问题",
        taskId: createUuidV7(),
        directorMessageId: createUuidV7(),
        ownerToken: createUuidV7(),
        expectedRevision: 8,
        now: minutesAfter(pairs.create.now, 20),
        hardExpiresAt: pairsCreated.thread.hardExpiresAt
      })
    ).resolves.toEqual({ kind: "limit_reached" });
    await store.closeThread({
      ...pairs.identity,
      now: minutesAfter(pairs.create.now, 21)
    });
  });
});
