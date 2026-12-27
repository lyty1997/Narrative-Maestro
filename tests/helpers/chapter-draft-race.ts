/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：用 PostgreSQL 实际阻塞关系控制保存和三类清理的提交顺序，复核 L2、版本、审计及幂等结果。
 */

import { sql } from "drizzle-orm";
import { expect, it, vi } from "vitest";

import {
  buildSystemDb,
  buildTenantDb,
  createChapterService,
  createContentSafetyService,
  createIdempotentUnitOfWork,
  createPgTransactions,
  sha256Hex,
  type ChapterId,
  type ChapterRecord,
  type ChapterService,
  type DbClient,
  type DbTransaction,
  type GitContentStore,
  type GitHistoryReader,
  type TenantContext
} from "@narrative-maestro/core";
import { createUuidV7 } from "@narrative-maestro/shared";
import {
  chapterPublishResultToVersionResource,
  draftDiscardToResponse,
  toChapterConflictCurrent
} from "../../apps/api/src/lib/wire/chapter-mapper.ts";

interface Fixture {
  readonly client: DbClient;
  readonly ctx: TenantContext;
  readonly chapterId: ChapterId;
  readonly store: GitContentStore & GitHistoryReader;
}

type Cleanup = "discard" | "publish" | "no-change";
type Step = Cleanup | "save" | "revert";
type Probe = (tx: DbTransaction, take: () => Promise<ChapterRecord | null>) => Promise<ChapterRecord | null>;

// 先写版本的一方在最终条件更新后才放行。等锁和外部故障注入均观察各入口的首次章节行锁。
function serviceFor(fixture: Fixture, probe?: { step: Step | "lock"; run: Probe }) {
  const { withTenantTransaction } = createPgTransactions({
    client: fixture.client,
    buildSystemDb,
    buildTenantDb(tx) {
      const db = buildTenantDb(tx);
      if (!probe) return db;
      const repo = db.chapters;
      if (probe.step === "publish") {
        const update = repo.publishGitRef.bind(repo);
        repo.publishGitRef = (input) => probe.run(tx, () => update(input));
      } else if (probe.step === "revert") {
        const update = repo.revertGitRef.bind(repo);
        repo.revertGitRef = (input) => probe.run(tx, () => update(input));
      } else if (probe.step === "no-change") {
        const update = repo.clearPublishedDraftIfCurrent.bind(repo);
        repo.clearPublishedDraftIfCurrent = (input) => probe.run(tx, () => update(input));
      } else {
        const lock = repo.lockChapterForDraftWrite.bind(repo);
        repo.lockChapterForDraftWrite = (id) => probe.run(tx, () => lock(id));
      }
      return db;
    }
  });
  const unused = (): never => {
    throw new Error("草稿竞态不应投影其它资源");
  };
  const service = createChapterService({
    withTenantTransaction,
    ...createIdempotentUnitOfWork({ withTenantTransaction }),
    gitContentStore: fixture.store,
    gitHistoryReader: fixture.store,
    contentSafetyService: createContentSafetyService([
      { term: "__test_only__", severity: "critical", category: "test" }
    ]),
    toChapterConflictCurrent,
    toDraftDiscardSnapshot: draftDiscardToResponse,
    toChapterVersionSnapshot: chapterPublishResultToVersionResource,
    toRuleConflictCurrent: unused,
    toChapterReviewDecisionSnapshot: unused,
    toChapterSnapshot: unused
  });
  return { service, withTenantTransaction };
}

interface Action {
  step: Step;
  execute(service: ChapterService): Promise<unknown>;
}

async function race(fixture: Fixture, first: Action, second: Action) {
  let waiterPid: number | undefined;
  let settled = false;
  let targetReturned = false;
  let pending: Promise<unknown> | undefined;
  const waiter = serviceFor(fixture, {
    step: "lock",
    run: async (tx, take) => {
      const [backend] = await tx.execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`);
      if (!backend) throw new Error("无法取得等待者连接");
      waiterPid = backend.pid;
      try {
        return await take();
      } finally {
        targetReturned = true;
      }
    }
  });
  const holder = serviceFor(fixture, {
    step: first.step,
    run: async (tx, take) => {
      const locked = await take();
      if (!locked || pending) throw new Error("首个命令未取得唯一章节行");
      pending = second
        .execute(waiter.service)
        .then(
          (value) => ({ value }),
          (error: unknown) => ({ error })
        )
        .finally(() => {
          settled = true;
        });
      // 在持锁连接上查等待者 PID，只有实际被本连接阻塞才放行。无第三把锁或额外连接。
      await vi.waitUntil(
        async () => {
          if (settled) throw new Error("第二条命令绕过行锁，提前完成");
          if (waiterPid === undefined) return false;
          const [row] = await tx.execute<{ blocked: boolean }>(sql`
          SELECT pg_backend_pid() = ANY(pg_blocking_pids(${waiterPid})) AS blocked
        `);
          // 后续 UPDATE 也可能阻塞，不能把它误当作已通过 SELECT FOR UPDATE 取得旧状态。
          if (targetReturned) throw new Error("第二条命令的目标语句未等待持锁连接");
          return row?.blocked;
        },
        { interval: 10, timeout: 8_000 }
      );
      return locked;
    }
  });
  try {
    const winner = await first.execute(holder.service);
    if (!pending) throw new Error("首个命令绕过预期的章节写入点");
    return { winner, loser: await pending };
  } finally {
    // holder 的事务先结束，否则失败路径可能自己等待持有的锁。
    await pending;
  }
}

function request() {
  return { requestId: createUuidV7(), traceId: createUuidV7(), startedAt: new Date() };
}

async function verifyRace(fixture: Fixture, cleanup: Cleanup, saveFirst: boolean) {
  const { ctx, chapterId, client, store } = fixture;
  const { service, withTenantTransaction } = serviceFor(fixture);
  const getRow = () => service.getChapter(ctx, chapterId);
  const events = () =>
    withTenantTransaction(ctx, (db) =>
      db.eventStore.list({ entityRef: { kind: "chapter", id: chapterId }, limit: 20 })
    );
  const versions = () =>
    withTenantTransaction(ctx, (db) => db.chapterVersions.listVersions(chapterId, { limit: 20 }));

  // 独立准备已发布基线。这里不能先调用待测清理，否则漏推进版本会在准备阶段报错，掩盖在途保存的结果。
  const original = "已经发布的基线。\n";
  const { projectId } = await getRow();
  const initial = await store.commitFile({
    gitRepoPath: `repos/${projectId}`,
    filePath: "chapters/v01/ch001.md",
    content: original,
    contentHash: sha256Hex(original),
    message: "[author] edit: 基线正文",
    author: { name: "test", email: "race@nm.local" }
  });
  const base = await withTenantTransaction(ctx, (db) =>
    db.chapterVersions.insertVersion({
      id: createUuidV7(),
      tenantId: ctx.tenantId,
      projectId,
      chapterId,
      gitRef: initial.sha,
      source: "author",
      createdByUserId: ctx.userId
    })
  );
  await client.system`UPDATE chapters SET status='USER_REVIEW', revision=2, draft_revision=3, git_ref=${base.gitRef}
    WHERE id=${chapterId}`;
  const save = (port: ChapterService, text: string, version: number, session = createUuidV7()) =>
    port.saveDraft(ctx, {
      chapterId,
      draftContentTemp: text,
      expectedRevision: 2,
      expectedBaseGitRef: base.gitRef,
      expectedDraftRevision: version,
      draftSessionId: session
    });
  const oldContent = cleanup === "no-change" ? original : "旧会话的在途正文。\n";
  await save(service, oldContent, 3);
  const before = await getRow();
  expect(before).toMatchObject({
    status: "USER_REVIEW",
    revision: 2,
    draftRevision: 4,
    gitRef: base.gitRef,
    draftContentTemp: oldContent
  });
  const beforeEvents = await events();
  const beforeVersions = await versions();
  expect(beforeVersions.items).toEqual([base]);

  const draftSession = createUuidV7();
  const newContent = "另一标签页的新正文。\r\n";
  const saving: Action = { step: "save", execute: (port) => save(port, newContent, 4, draftSession) };
  const operationType = cleanup === "discard" ? "chapter.draft.discard" : "chapter.publish";
  const idempotencyKey = `${operationType}:${createUuidV7()}`;
  const commitMessage = "发起清理";
  const action: Action = {
    step: cleanup,
    execute: (port) =>
      cleanup === "discard"
        ? port.discardDraft(
            ctx,
            request(),
            { chapterId, expectedDraftRevision: 4 },
            { operationType, idempotencyKey }
          )
        : port.publish(
            ctx,
            request(),
            {
              chapterId,
              chapterRevision: 2,
              baseGitRef: base.gitRef,
              draftRevision: 4,
              commitMessage,
              submitForReview: false
            },
            { operationType, idempotencyKey }
          )
  };
  const { winner, loser } = saveFirst
    ? await race(fixture, saving, action)
    : await race(fixture, action, saving);
  const after = await getRow();
  const gitHead = () => store.getFile(`repos/${before.projectId}`, "chapters/v01/ch001.md", "main");
  const file = await gitHead();
  if (file === null) throw new Error("已发布的文件消失");
  // §3.5 普通发布到达 tx2 前已经推进 Gitea。若竞争落败，孤儿不可冒充已登记的 PG 版本。
  if (cleanup === "publish") {
    expect(file.content).toBe(oldContent);
    expect(file.lastCommitSha).not.toBe(base.gitRef);
  } else {
    expect(file).toMatchObject({ content: original, lastCommitSha: base.gitRef });
  }
  const published = !saveFirst && cleanup === "publish";
  expect(after).toMatchObject({
    status: before.status,
    revision: published ? 3 : 2,
    gitRef: published ? file.lastCommitSha : base.gitRef,
    draftRevision: 5,
    draftBaseChapterRevision: saveFirst ? 2 : null,
    draftBaseGitRef: saveFirst ? base.gitRef : null,
    draftContentTemp: saveFirst ? newContent : null,
    draftSessionId: saveFirst ? draftSession : null
  });
  if (saveFirst) expect(after.draftUpdatedAt).toBeInstanceOf(Date);
  else expect(after.draftUpdatedAt).toBeNull();
  // HEAD 可能已经移动，但用户看到的正式正文只取已在 PG 登记的引用。
  const visible = await service.getChapterWithContent(ctx, chapterId);
  expect(visible.chapter.gitRef).toBe(after.gitRef);
  expect(visible.content).toBe(published ? oldContent : original);

  const current = {
    chapter_id: chapterId,
    draft_revision: 5,
    draft_base_chapter_revision: saveFirst ? 2 : null,
    draft_base_git_ref: saveFirst ? base.gitRef : null,
    draft_content_temp: saveFirst ? newContent : null,
    draft_session_id: saveFirst ? draftSession : null,
    draft_updated_at: after.draftUpdatedAt?.toISOString() ?? null
  };
  expect(loser).toMatchObject({
    error: {
      code: "chapter.draft_revision_conflict",
      httpStatus: 409,
      current,
      params: { chapter_id: chapterId, expected_revision: 4, actual_revision: 5 }
    }
  });

  const snapshots = () => client.system<
    {
      status: string;
      response_status: number;
      response_body: unknown;
      resource_type: string | null;
      resource_id: string | null;
    }[]
  >`
    SELECT status, response_status, response_body, resource_type, resource_id FROM idempotency_keys
    WHERE tenant_id=${ctx.tenantId} AND user_id=${ctx.userId}
      AND operation_type=${operationType} AND idempotency_key=${idempotencyKey}`;
  const frozen = await snapshots();
  expect(frozen).toHaveLength(1);
  const finalEvents = await events();
  const finalVersions = await versions();
  if (saveFirst) {
    expect(winner).toEqual({
      chapterId,
      draftRevision: 5,
      draftUpdatedAt: after.draftUpdatedAt,
      draftBaseChapterRevision: 2,
      draftBaseGitRef: base.gitRef
    });
    expect(frozen[0]).toMatchObject({
      status: "failed_final",
      response_status: 409,
      response_body: { error_code: "chapter.draft_revision_conflict", current }
    });
  } else if (cleanup === "discard") {
    const result = { chapterId, draftRevision: 5, discarded: true };
    expect(winner).toEqual({ replayed: false, result });
    expect(frozen[0]).toEqual({
      status: "succeeded",
      response_status: 200,
      resource_type: "chapter",
      resource_id: chapterId,
      response_body: draftDiscardToResponse(result)
    });
    expect(
      finalEvents.filter((event) => event.kind === "chapter.draft_discarded").map((event) => event.payload)
    ).toEqual([
      {
        chapter_id: chapterId,
        draft_session_id: before.draftSessionId,
        before_draft_revision: 4,
        after_draft_revision: 5
      }
    ]);
  } else {
    const registered = finalVersions.items[0];
    if (!registered) throw new Error("发布结果缺少版本行");
    expect(registered).toMatchObject({ gitRef: file.lastCommitSha, source: "author" });
    expect(winner).toMatchObject({ replayed: false, result: { version: registered, chapter: after } });
    expect(frozen[0]).toEqual({
      status: "succeeded",
      response_status: 201,
      resource_type: "chapter_version",
      resource_id: registered.id,
      response_body: chapterPublishResultToVersionResource({
        chapter: after,
        version: registered,
        commitMessage
      })
    });
    if (published) {
      const event = finalEvents.find(
        (item) => item.kind === "chapter.published" && item.gitRef === file.lastCommitSha
      );
      expect(event?.payload).toMatchObject({
        idempotency_key: idempotencyKey,
        git_ref: file.lastCommitSha,
        commit_message: commitMessage
      });
    }
  }
  if (published) {
    expect(finalVersions.items).toHaveLength(2);
    expect(finalVersions.items[1]).toEqual(base);
  } else expect(finalVersions).toEqual(beforeVersions);
  if (saveFirst || cleanup === "no-change") expect(finalEvents).toEqual(beforeEvents);
  else {
    expect(finalEvents).toHaveLength(beforeEvents.length + 1);
    for (const event of beforeEvents) expect(finalEvents).toContainEqual(event);
  }
  expect(await action.execute(service)).toEqual({
    replayed: true,
    responseStatus: frozen[0]?.response_status,
    responseBody: frozen[0]?.response_body
  });
  expect(await getRow()).toEqual(after);
  expect(await events()).toEqual(finalEvents);
  expect(await versions()).toEqual(finalVersions);
  expect(await snapshots()).toEqual(frozen);
  expect(await gitHead()).toEqual(file);
}

async function prepareRevert(fixture: Fixture, content = "保留草稿") {
  const { client, ctx, chapterId, store } = fixture;
  const { service, withTenantTransaction } = serviceFor(fixture);
  const getRow = () => service.getChapter(ctx, chapterId);
  const { projectId } = await getRow();
  const gitRepoPath = `repos/${projectId}`;
  const filePath = "chapters/v01/ch001.md";
  async function version(content: string) {
    const result = await store.commitFile({
      gitRepoPath,
      filePath,
      content,
      contentHash: sha256Hex(content),
      message: "[author] edit: 基线正文",
      author: { name: "test", email: "basis@nm.local" }
    });
    return withTenantTransaction(ctx, (db) =>
      db.chapterVersions.insertVersion({
        id: createUuidV7(),
        tenantId: ctx.tenantId,
        projectId,
        chapterId,
        gitRef: result.sha,
        source: "author",
        createdByUserId: ctx.userId
      })
    );
  }
  const target = await version("旧版");
  const original = await version("正式版");
  await client.system`UPDATE chapters SET status='USER_REVIEW', revision=7, draft_revision=3, git_ref=${original.gitRef} WHERE id=${chapterId}`;
  const save = {
    chapterId,
    draftContentTemp: content,
    expectedDraftRevision: 3,
    expectedRevision: 7,
    expectedBaseGitRef: original.gitRef,
    draftSessionId: createUuidV7()
  };
  await service.saveDraft(ctx, save);
  const key = {
    operationType: "chapter.revert",
    idempotencyKey: `chapter.revert:${createUuidV7()}`
  } as const;
  const revert: Action = {
    step: "revert",
    execute: (port) =>
      port.revert(
        ctx,
        request(),
        {
          chapterId,
          chapterRevision: 7,
          targetSha: target.gitRef,
          commitMessage: "[author] revert: 选择旧版",
          submitForReview: false
        },
        key
      )
  };
  const gitHead = () => store.getFile(gitRepoPath, filePath, "main");
  const observed = async () => ({
    chapter: await getRow(),
    file: await gitHead(),
    events: await withTenantTransaction(ctx, (db) =>
      db.eventStore.list({ entityRef: { kind: "chapter", id: chapterId }, limit: 20 })
    ),
    versions: await withTenantTransaction(ctx, (db) =>
      db.chapterVersions.listVersions(chapterId, { limit: 20 })
    )
  });
  return { save, service, revert, getRow, observed };
}

async function verifyRevert(fixture: Fixture, saveFirst: boolean) {
  const { ctx, chapterId } = fixture;
  const { save, service, revert, observed } = await prepareRevert(fixture);
  const pending = {
    ...save,
    expectedDraftRevision: 4,
    draftContentTemp: "先提交的草稿\r\n",
    draftSessionId: createUuidV7()
  };
  const saving: Action = { step: "save", execute: (port) => port.saveDraft(ctx, pending) };
  const old = await service.getDraft(ctx, chapterId);
  const { winner, loser } = saveFirst
    ? await race(fixture, saving, revert)
    : await race(fixture, revert, saving);
  const after = await observed();
  const draft = await service.getDraft(ctx, chapterId);
  if (saveFirst) {
    expect(winner).toEqual({
      chapterId,
      draftRevision: 5,
      draftUpdatedAt: draft.draftUpdatedAt,
      draftBaseChapterRevision: 7,
      draftBaseGitRef: save.expectedBaseGitRef
    });
    expect(loser).toMatchObject({ value: { replayed: false } });
    expect(draft.draftUpdatedAt).toBeInstanceOf(Date);
    expect(draft).toEqual({
      ...old,
      draftContentTemp: pending.draftContentTemp,
      draftRevision: 5,
      draftUpdatedAt: draft.draftUpdatedAt,
      draftSessionId: pending.draftSessionId
    });
  } else {
    expect(winner).toMatchObject({ replayed: false });
    expect(loser).toMatchObject({
      error: { code: "chapter.revision_conflict", params: { expected_revision: 7, actual_revision: 8 } }
    });
    expect(draft).toEqual(old);
  }
  expect(after.chapter).toMatchObject({
    revision: 8,
    draftBaseChapterRevision: 7,
    draftBaseGitRef: save.expectedBaseGitRef
  });
  expect(after.file).toMatchObject({ content: "旧版", lastCommitSha: after.chapter.gitRef });
  expect(after.versions.items).toHaveLength(3);
  expect(after.events.filter((x) => x.kind === "chapter.reverted")).toHaveLength(1);
  expect(await revert.execute(service)).toMatchObject({ replayed: true, responseStatus: 201 });
  expect(await observed()).toEqual(after);
}

async function verifyOldDraft(fixture: Fixture) {
  const { ctx, chapterId, store } = fixture;
  const { save, service, revert, observed } = await prepareRevert(fixture);
  const initial = await service.getDraft(ctx, chapterId);
  await revert.execute(service);
  const before = await observed();
  expect(before.chapter).toMatchObject({
    revision: 8,
    draftRevision: 4,
    draftContentTemp: save.draftContentTemp
  });
  expect(before.file).toMatchObject({ content: "旧版", lastCommitSha: before.chapter.gitRef });
  // 第二个无 L1 服务实例，只靠正常读取恢复。真实 PG/Git，命令端口同时计数以识别内容复用的零提交假阳性。
  const commitFile = vi.fn(store.commitFile.bind(store));
  const other = serviceFor({
    ...fixture,
    store: { commitFile, getFile: store.getFile.bind(store), listCommits: store.listCommits.bind(store) }
  }).service;
  expect(await other.getDraft(ctx, chapterId)).toEqual(initial);
  expect(initial).toMatchObject({ draftBaseChapterRevision: 7, draftBaseGitRef: save.expectedBaseGitRef });
  const old = {
    ...save,
    expectedDraftRevision: 4,
    draftContentTemp: "仅换参数",
    draftSessionId: createUuidV7()
  };
  const fresh = { ...old, expectedRevision: 8, expectedBaseGitRef: before.chapter.gitRef };
  const conflict = {
    code: "chapter.draft_base_conflict",
    params: { chapter_id: chapterId, reason: "changed" },
    current: {
      draft_revision: 4,
      draft_base_chapter_revision: 7,
      draft_base_git_ref: save.expectedBaseGitRef,
      draft_content_temp: save.draftContentTemp
    }
  };
  await expect(other.saveDraft(ctx, old)).rejects.toMatchObject({ code: "chapter.revision_conflict" });
  await expect(other.saveDraft(ctx, fresh)).rejects.toMatchObject(conflict);
  const opts = {
    operationType: "chapter.publish",
    idempotencyKey: `chapter.publish:${createUuidV7()}`
  } as const;
  const publish = () =>
    other.publish(
      ctx,
      request(),
      {
        chapterId,
        chapterRevision: 8,
        baseGitRef: before.chapter.gitRef,
        draftRevision: 4,
        commitMessage: "[author] edit: 旧稿",
        submitForReview: false
      },
      opts
    );
  await expect(publish()).rejects.toMatchObject(conflict);
  expect(commitFile).not.toHaveBeenCalled();
  expect(await observed()).toEqual(before);
  const adopt = { ...fresh, adoptCurrentBase: true as const };
  await expect(other.saveDraft(ctx, adopt)).resolves.toMatchObject({
    draftRevision: 5,
    draftBaseChapterRevision: 8,
    draftBaseGitRef: before.chapter.gitRef
  });
  const next = { ...fresh, expectedDraftRevision: 5, draftContentTemp: "继续写" };
  await expect(other.saveDraft(ctx, next)).resolves.toMatchObject({ draftRevision: 6 });
  const latest = await observed();
  expect(latest.chapter.draftUpdatedAt).toBeInstanceOf(Date);
  await expect(service.saveDraft(ctx, adopt)).rejects.toMatchObject({
    code: "chapter.draft_revision_conflict"
  });
  expect(await publish()).toMatchObject({
    replayed: true,
    responseStatus: 409,
    responseBody: { error_code: conflict.code, current: conflict.current, params: conflict.params }
  });
  expect(await revert.execute(other)).toMatchObject({ replayed: true, responseStatus: 201 });
  expect(commitFile).not.toHaveBeenCalled();
  expect(await observed()).toEqual(latest);
  expect(latest).toEqual({
    ...before,
    chapter: {
      ...before.chapter,
      draftSessionId: next.draftSessionId,
      draftUpdatedAt: latest.chapter.draftUpdatedAt,
      draftRevision: 6,
      draftBaseChapterRevision: 8,
      draftBaseGitRef: before.chapter.gitRef,
      draftContentTemp: next.draftContentTemp,
      draftSources: [{ source: "unknown", start: 0, end: Array.from(next.draftContentTemp).length }],
      revision: 8,
      gitRef: before.chapter.gitRef
    }
  });
}

// 最终事务的故障注入只改变来源，固定主版本、当前引用、草稿版本和原文。
// 否则三把旧锁已足够挡住写入，无法证明新增谓词必要。
async function verifyPublishOrigin(
  fixture: Fixture,
  step: "publish" | "no-change",
  stage: "before" | "final"
) {
  const { client, ctx, chapterId, store } = fixture;
  const { save, service, observed } = await prepareRevert(
    fixture,
    step === "no-change" ? "正式版" : "保留草稿"
  );
  const report = (await service.getChapterDetail(ctx, chapterId)).latestReview;
  if (!report?.reviewedRuleId) throw new Error("缺少可重送的审核规则");
  const ruleId = report.reviewedRuleId;
  const before = await observed();
  const commitFile = vi.fn(store.commitFile.bind(store));
  const injected = vi.fn(async () => {
    if (stage === "before")
      await client.system`UPDATE chapters SET draft_base_chapter_revision=NULL,draft_base_git_ref=NULL WHERE id=${chapterId}`;
    else await client.system`UPDATE chapters SET draft_base_git_ref=NULL WHERE id=${chapterId}`;
  });
  if (stage === "before") await injected();
  const probe =
    stage === "before"
      ? undefined
      : {
          step: "lock" as const,
          run: async (_tx: DbTransaction, take: () => Promise<ChapterRecord | null>) => {
            await injected();
            return take();
          }
        };
  const port = serviceFor(
    {
      ...fixture,
      store: { commitFile, getFile: store.getFile.bind(store), listCommits: store.listCommits.bind(store) }
    },
    probe
  ).service;
  const opts = {
    operationType: "chapter.publish",
    idempotencyKey: `chapter.publish:${createUuidV7()}`
  } as const;
  const submit = () =>
    port.publish(
      ctx,
      request(),
      {
        chapterId,
        chapterRevision: 7,
        draftRevision: 4,
        baseGitRef: save.expectedBaseGitRef,
        commitMessage: "[author] edit: 送审",
        submitForReview: true,
        reviewRuleId: ruleId,
        reviewRuleRevision: 1
      },
      opts
    );
  const reason = stage === "before" ? "unknown" : "changed";
  const base = stage === "before" ? null : 7;
  await expect(submit()).rejects.toMatchObject({
    code: "chapter.draft_base_conflict",
    httpStatus: 409,
    params: { chapter_id: chapterId, reason },
    current: {
      draft_revision: 4,
      draft_content_temp: save.draftContentTemp,
      draft_base_chapter_revision: base,
      draft_base_git_ref: null
    }
  });
  const after = await observed();
  expect(after.chapter).toEqual({ ...before.chapter, draftBaseChapterRevision: base, draftBaseGitRef: null });
  expect(after.versions).toEqual(before.versions);
  expect(after.events).toEqual(before.events);
  if (step === "publish" && stage === "final") {
    expect(after.file?.content).toBe(save.draftContentTemp);
    expect(after.file?.lastCommitSha).not.toBe(save.expectedBaseGitRef);
    expect((await service.getChapterWithContent(ctx, chapterId)).content).toBe("正式版");
  } else expect(after.file).toEqual(before.file);
  expect(await submit()).toMatchObject({
    replayed: true,
    responseStatus: 409,
    responseBody: { error_code: "chapter.draft_base_conflict", params: { reason } }
  });
  expect(commitFile).toHaveBeenCalledTimes(stage === "before" ? 0 : 1);
  expect(injected).toHaveBeenCalledTimes(1);
  expect(await observed()).toEqual(after);
}

export function defineDraftCleanupRaces(seed: () => Promise<Fixture>): void {
  it.each([
    ["publish", "before"],
    ["no-change", "before"],
    ["publish", "final"],
    ["no-change", "final"]
  ] as const)(
    "#329 %s 在 %s 单独改变来源仍拒绝发布",
    async (step, stage) => {
      await verifyPublishOrigin(await seed(), step, stage);
    },
    30000
  );
  it("#329 直接发布回退前的旧草稿不得改写正式版", async () => {
    await verifyOldDraft(await seed());
  }, 30000);
  it.each(["save-first", "revert-first"] as const)(
    "#329 回退与保存共用真实章节行锁 %s",
    async (order) => {
      await verifyRevert(await seed(), order === "save-first");
    },
    30000
  );
  it.each([
    ["discard", "save-first"],
    ["discard", "cleanup-first"],
    ["publish", "save-first"],
    ["publish", "cleanup-first"],
    ["no-change", "save-first"],
    ["no-change", "cleanup-first"]
  ] as const)(
    "#205 %s %s 只允许一个版本胜出",
    async (cleanup, order) => {
      await verifyRace(await seed(), cleanup, order === "save-first");
    },
    30_000
  );
}
