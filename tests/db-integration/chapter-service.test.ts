/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：使用真实 PostgreSQL 验证章节应用服务的事务、权限与回归边界。
 */

/**
 * A.08 ChapterService 真 PG 集成矩阵：create(UoW)/get/list 的契约行为 + publish 顺延校验。
 * 需 docker PG + db:migrate + db:roles；用 `pnpm test:db` 跑。每个用例造全新 tenant/project 自隔离。
 *
 * 覆盖：① createChapter 首次落库 + 同 key 同 hash 重放 ② 父项目不存在 / 跨租户 → project.not_found
 *      ③ 章节号唯一冲突 → DomainError(final) + 重放原 409 ④ getChapter 跨租户 / 不存在 / 归属项目软删 → chapter.not_found
 *      ⑤ listChapters 按章号升序 + 跨租户项目 not_found
 *      ⑥ publish（A.11-P3，真 PG + 假 Gitea）：首发 commit+版本行+事件 / 同 key 重放 / 无变化收口 /
 *         崩溃自愈补登（§3.5-③）/ submit_for_review 迁 REVIEWING / 三类冲突 commit 前拒（无孤儿）/ 跨租户 not_found。
 *      ⑦ 版本读（A.11-P4）：listVersions 倒序 + 拼 Gitea message + 游标分页 + 空页不调 Gitea + Gitea 不可用；
 *         getVersion 正文+message / 未登记 sha / 跨租户 / Gitea 不可用；diffVersions 增删行 / sha 不存在。
 *         真 Gitea 端到端矩阵留 P6（#25）。
 */
import { Buffer } from "node:buffer";

import { sql } from "drizzle-orm";
import { Hono } from "hono";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import {
  buildSystemDb,
  buildTenantDb,
  computeRequestHash,
  createChapterService,
  createContentSafetyService,
  createDbClient,
  createIdempotentUnitOfWork,
  createPgTransactions,
  createRuleService,
  ContentSafetyResultContractError,
  DomainError,
  loadDbPoolConfigFromEnv,
  RepositoryConflictError,
  sha256Hex
} from "@narrative-maestro/core";
import type {
  ChapterConflictErrorCode,
  ChapterId,
  ChapterRecord,
  ChapterRepository,
  ChapterService,
  CommandContext,
  ContentSafetyDomainError,
  ContentSafetyService,
  CreateChapterCommand,
  DbClient,
  GetFileResult,
  GitContentStore,
  GitHistoryReader,
  ProjectId,
  ProjectInsert,
  PublishChapterCommand,
  RequestContext,
  RevertChapterCommand,
  RuleId,
  TenantContext,
  VolumeId,
  WithSystemTransaction,
  WithIdempotentUnitOfWork,
  WithTenantTransaction
} from "@narrative-maestro/core";
import type { ChapterStatus, OperationType } from "@narrative-maestro/shared";
import { createUuidV7, RuleCreateRequestSchema } from "@narrative-maestro/shared";
import {
  chapterDetailToResource,
  draftDiscardToResponse
} from "../../apps/api/src/lib/wire/chapter-mapper.ts";
import { defineDraftCleanupRaces } from "../helpers/chapter-draft-race.ts";
import { onError } from "../../apps/api/src/middleware/error-handler.ts";
import { requestContext } from "../../apps/api/src/middleware/request-context.ts";
import { createChapterRoutes } from "../../apps/api/src/routes/chapters.ts";
import type { AppEnv } from "../../apps/api/src/types.ts";

// ── fake GitContentStore & GitHistoryReader：内存版，镜像真 GiteaClient（P3/P4 用真 PG + 假 Gitea，
// 真 Gitea 端到端留 P6/#25）。相对 P3 升级：按 commit sha 存历史正文（getVersion/diff 取历史版本正文需要），
// 维护 per-file commit 顺序（listVersions/getVersion 拼 message）。content 未变则复用既有 commit（reused=true，不计 put）。
interface FakeGitStore {
  readonly port: GitContentStore & GitHistoryReader;
  putCount(): number; // 实际发起的「新 commit」次数（复用不计）——验「无变化不新 commit」「冲突 commit 前拒」
  commitFileCount(): number; // commitFile 端口调用次数——验内容安全拦截时连 Gitea 内部预读都不触发
  getFileCount(): number;
  listCommitsCount(): number; // listCommits 被调次数——验「空版本页不调 Gitea」
  setDown(down: boolean): void; // 模拟 Gitea 不可用：getFile/listCommits/commitFile 抛错 → service 映射 gitea.unavailable
}
function createFakeGitStore(): FakeGitStore {
  // 每个新 commit 记一条（sha 全局唯一）：按 sha 存历史正文，支撑 getFile(ref=历史sha) / diff。
  const commits = new Map<
    string,
    { repo: string; path: string; content: string; message: string; blobSha: string }
  >();
  const headByFile = new Map<string, string>(); // repo::path -> main HEAD sha
  const orderByFile = new Map<string, string[]>(); // repo::path -> [sha 旧..新]（listCommits 反转成倒序）
  let puts = 0;
  let commitCalls = 0;
  let getCalls = 0;
  let listCalls = 0;
  let down = false;
  const fileKey = (repo: string, path: string): string => `${repo}::${path}`;
  const ensureUp = (): void => {
    if (down) throw new Error("fake: Gitea 不可用");
  };
  const readAtMain = (repo: string, path: string): GetFileResult | null => {
    const head = headByFile.get(fileKey(repo, path));
    if (head === undefined) return null;
    const c = commits.get(head);
    return c === undefined ? null : { content: c.content, blobSha: c.blobSha, lastCommitSha: head };
  };
  const port: GitContentStore & GitHistoryReader = {
    getFile(repo, path, ref) {
      ensureUp();
      getCalls += 1;
      // ref="main" → 取该文件 HEAD；否则按历史 commit sha 取（getVersion/diff）。
      if (ref === "main") return Promise.resolve(readAtMain(repo, path));
      const c = commits.get(ref);
      if (c === undefined) return Promise.resolve(null);
      // sha 存在但属别的仓/文件 → 视为本文件无此版本（一仓多文件，sha 全局唯一不会撞，此判仅防御）。
      if (c.repo !== repo || c.path !== path) return Promise.resolve(null);
      return Promise.resolve({ content: c.content, blobSha: c.blobSha, lastCommitSha: ref });
    },
    commitFile(input) {
      ensureUp();
      commitCalls += 1;
      if (sha256Hex(input.content) !== input.contentHash) {
        return Promise.reject(new Error("fake: contentHash 与 content 不自洽"));
      }
      const head = readAtMain(input.gitRepoPath, input.filePath);
      if (head !== null && sha256Hex(head.content) === input.contentHash) {
        // previousContentLength = 当前 HEAD 正文长度（reused，镜像真 GiteaClient）。
        return Promise.resolve({
          sha: head.lastCommitSha,
          reused: true,
          previousContentLength: head.content.length
        });
      }
      puts += 1;
      const sha = sha256Hex(`commit:${String(puts)}:${input.content}`); // 64 hex，过 GitRefSchema
      const k = fileKey(input.gitRepoPath, input.filePath);
      commits.set(sha, {
        repo: input.gitRepoPath,
        path: input.filePath,
        content: input.content,
        message: input.message,
        blobSha: sha256Hex(`blob:${input.content}`)
      });
      headByFile.set(k, sha);
      const order = orderByFile.get(k) ?? [];
      order.push(sha);
      orderByFile.set(k, order);
      // previousContentLength = commit 前 HEAD 正文长度：首发 head===null → null，否则旧正文长度（镜像真 GiteaClient）。
      return Promise.resolve({
        sha,
        reused: false,
        previousContentLength: head === null ? null : head.content.length
      });
    },
    listCommits(repo, path, query) {
      ensureUp();
      listCalls += 1;
      const order = orderByFile.get(fileKey(repo, path)) ?? [];
      const newestFirst = [...order].reverse();
      const start = newestFirst.indexOf(query.ref);
      if (start < 0) return Promise.resolve([]); // ref 非本文件 commit（孤儿/边界）→ 空
      const slice = newestFirst.slice(start, start + query.limit);
      return Promise.resolve(slice.map((sha) => ({ sha, message: commits.get(sha)?.message ?? "" })));
    }
  };
  return {
    port,
    putCount: () => puts,
    commitFileCount: () => commitCalls,
    getFileCount: () => getCalls,
    listCommitsCount: () => listCalls,
    setDown: (value) => {
      down = value;
    }
  };
}

interface DeferredSignal {
  readonly promise: Promise<void>;
  resolve(): void;
}

function createDeferredSignal(): DeferredSignal {
  let resolvePromise: (() => void) | null = null;
  const promise = new Promise<void>((resolve) => {
    resolvePromise = resolve;
  });
  return {
    promise,
    resolve() {
      if (resolvePromise === null) throw new Error("deferred signal 未初始化");
      resolvePromise();
    }
  };
}

// 把 externalEffect 卡在 commitFile 已完成、结果返回 UoW 之前，精确打开「预校验/外部 effect 与 tx2」并发窗口。
function createCommitBarrierStore(base: GitContentStore): {
  readonly port: GitContentStore;
  readonly effectCompleted: Promise<void>;
  release(): void;
} {
  const completed = createDeferredSignal();
  const release = createDeferredSignal();
  let shouldBlock = true;
  return {
    port: {
      getFile: (repo, path, ref) => base.getFile(repo, path, ref),
      commitFile: async (input) => {
        const result = await base.commitFile(input);
        if (shouldBlock) {
          shouldBlock = false;
          completed.resolve();
          await release.promise;
        }
        return result;
      }
    },
    effectCompleted: completed.promise,
    release: () => {
      release.resolve();
    }
  };
}

let client: DbClient;
let withTenantTransaction: WithTenantTransaction;
let withSystemTransaction: WithSystemTransaction;
let withIdempotentUnitOfWork: WithIdempotentUnitOfWork;
let service: ChapterService;
let fakeGit: FakeGitStore;
const defaultVolumeByProject = new Map<ProjectId, VolumeId>();
const reviewedRuleByChapter = new Map<ChapterId, RuleId>();
const allowAllContentSafetyService = createContentSafetyService([
  { term: "__content_safety_test_only__", severity: "critical", category: "test" }
]);

function testConflictCurrent(code: ChapterConflictErrorCode, chapter: Readonly<ChapterRecord>): unknown {
  return {
    kind: code,
    chapter_id: chapter.id,
    revision: chapter.revision,
    draft_revision: chapter.draftRevision,
    git_ref: chapter.gitRef
  };
}

function createTestChapterService(
  gitContentStore: GitContentStore = fakeGit.port,
  toChapterConflictCurrent: (
    code: ChapterConflictErrorCode,
    chapter: Readonly<ChapterRecord>
  ) => unknown = testConflictCurrent,
  uow: WithIdempotentUnitOfWork = withIdempotentUnitOfWork,
  transaction: WithTenantTransaction = withTenantTransaction,
  gitHistoryReader: GitHistoryReader = fakeGit.port,
  contentSafetyService: ContentSafetyService = allowAllContentSafetyService,
  autoReviewWakeSink?: { wake(requestId: string): Promise<void> | void },
  onBackgroundError?: (context: string, error: unknown) => void
): ChapterService {
  return createChapterService({
    withTenantTransaction: transaction,
    withIdempotentUnitOfWork: uow,
    gitContentStore,
    gitHistoryReader,
    contentSafetyService,
    toChapterSnapshot: (c): unknown => ({ id: c.id, chapter_number: c.chapterNumber, title: c.title }),
    toDraftDiscardSnapshot: draftDiscardToResponse,
    toChapterReviewDecisionSnapshot: (result): unknown => ({ id: result.chapter.id }),
    toChapterVersionSnapshot: (r): unknown => ({
      sha: r.version.gitRef,
      source: r.version.source,
      message: r.commitMessage
    }),
    toChapterConflictCurrent,
    toRuleConflictCurrent: (rule): unknown => ({ id: rule.id, revision: rule.revision }),
    ...(autoReviewWakeSink === undefined ? {} : { autoReviewWakeSink }),
    ...(onBackgroundError === undefined ? {} : { onBackgroundError })
  });
}

beforeAll(async () => {
  client = await createDbClient(loadDbPoolConfigFromEnv(process.env));
  const tx = createPgTransactions({ client, buildTenantDb, buildSystemDb });
  withTenantTransaction = tx.withTenantTransaction;
  withSystemTransaction = tx.withSystemTransaction;
  ({ withIdempotentUnitOfWork } = createIdempotentUnitOfWork({
    withTenantTransaction: tx.withTenantTransaction
  }));
  fakeGit = createFakeGitStore();
  service = createTestChapterService();
});

type ReviewVersionMode = "publish" | "revert";

async function seedReviewVersionWrite(
  mode: ReviewVersionMode,
  noChange: boolean,
  uppercase?: "chapter" | "rule" | "both",
  submitForReview = true
) {
  const ctx = await seedTenant();
  const projectId = await seedProject(ctx);
  const created = await service.createChapter(
    ctx,
    mkReq(),
    mkCmd(projectId, 1, "审核基线"),
    mkOpts("chapter.create")
  );
  if (created.replayed) throw new Error("创建章节意外重放");
  const chapterId = created.result.id;
  await seedReviewedRule(ctx, projectId, chapterId, 1);
  const ruleId = reviewedRuleByChapter.get(chapterId);
  if (ruleId === undefined) throw new Error("缺少审核 Rule fixture");
  await transitionChapter(ctx, chapterId, "BACKLOG", "DRAFTING");
  await transitionChapter(ctx, chapterId, "DRAFTING", "REVIEWING");
  await transitionChapter(ctx, chapterId, "REVIEWING", "USER_REVIEW");
  // 先走完工作流再首次保存，确保发布的正文确实基于当前可编辑版本。
  await service.saveDraft(ctx, {
    chapterId,
    expectedDraftRevision: 1,
    expectedRevision: 4,
    expectedBaseGitRef: null,
    draftContentTemp: "已审核基线正文",
    draftSessionId: createUuidV7()
  });
  const beforeFirst = await mustReadChapter(ctx, chapterId);
  const first = await service.publish(
    ctx,
    mkReq(),
    pubCmd({
      chapterId,
      chapterRevision: beforeFirst.revision,
      draftRevision: beforeFirst.draftRevision,
      baseGitRef: beforeFirst.gitRef
    }),
    mkOpts("chapter.publish")
  );
  if (first.replayed) throw new Error("基础版本不应为 replay");
  const targetSha = first.result.version.gitRef;
  if (mode === "revert" && !noChange) await publishContent(ctx, chapterId, "需要回退的较新正文", "新版");
  if (mode === "publish") {
    const chapter = await mustReadChapter(ctx, chapterId);
    await withTenantTransaction(ctx, (db) =>
      db.chapters.saveDraft({
        chapterId,
        expectedRevision: chapter.revision,
        expectedBaseGitRef: chapter.gitRef,
        expectedDraftRevision: chapter.draftRevision,
        draftSessionId: createUuidV7(),
        draftContentTemp: noChange ? "已审核基线正文" : "提交审核的新正文"
      })
    );
  }
  const before = await mustReadChapter(ctx, chapterId);
  const command =
    mode === "publish"
      ? pubCmd({
          chapterId,
          chapterRevision: before.revision,
          draftRevision: before.draftRevision,
          baseGitRef: before.gitRef,
          submitForReview
        })
      : revCmd({ chapterId, chapterRevision: before.revision, targetSha, submitForReview });
  if (uppercase === "chapter" || uppercase === "both") command.chapterId = chapterId.toUpperCase();
  if (uppercase === "rule" || uppercase === "both") command.reviewRuleId = ruleId.toUpperCase();
  const opts = mkOpts(mode === "publish" ? "chapter.publish" : "chapter.revert");
  const execute = (target: ChapterService) =>
    mode === "publish"
      ? target.publish(ctx, mkReq(), command as PublishChapterCommand, opts)
      : target.revert(ctx, mkReq(), command as RevertChapterCommand, opts);
  return { ctx, projectId, chapterId, ruleId, before, command, opts, execute };
}

describe("#252 publish / revert 审核事实与跨存储恢复", () => {
  it.each(
    (["publish", "revert"] as const).flatMap((mode) =>
      [false, true].flatMap((noChange) => [false, true].map((patchFirst) => ({ mode, noChange, patchFirst })))
    )
  )(
    "$mode 关闭重审与侧栏保存竞争，复用=$noChange，侧栏先锁=$patchFirst",
    async ({ mode, noChange, patchFirst }) => {
      const fixture = await seedReviewVersionWrite(mode, noChange, undefined, false);
      const { ctx, chapterId, ruleId, before } = fixture;
      const versions = () =>
        withTenantTransaction(ctx, (db) => db.chapterVersions.listVersions(chapterId, { limit: 10 }));
      const original = await versions();
      const puts = fakeGit.putCount();
      let pending: Promise<unknown> | undefined;
      // 先行者刚拿到安排锁时启动另一个真实服务。等 PostgreSQL 确认对方阻塞后才继续，
      // 旧锁序会让双方各持有对方写入所需的行锁，不依赖两次请求恰好同时到达。
      const transactions = createPgTransactions({
        client,
        buildSystemDb,
        buildTenantDb(tx) {
          const db = buildTenantDb(tx);
          const compete = async (id: string) => {
            if (pending || id !== ruleId) return;
            pending = (patchFirst ? write() : patch()).catch((error: unknown) => error);
            await vi.waitUntil(
              async () => {
                const [row] = await tx.execute<{ waiting: boolean }>(sql`
                  SELECT EXISTS(SELECT FROM pg_locks
                    WHERE NOT granted AND pg_backend_pid()=ANY(pg_blocking_pids(pid))) AS waiting`);
                return row?.waiting;
              },
              { interval: 10, timeout: 5000 }
            );
          };
          const lock = db.rules.lockRuleForReviewBasis.bind(db.rules);
          const update = db.rules.updateRule.bind(db.rules);
          db.rules.lockRuleForReviewBasis = async (id) => {
            const rule = await lock(id);
            if (!patchFirst) await compete(id);
            return rule;
          };
          db.rules.updateRule = async (patch) => {
            const rule = await update(patch);
            if (patchFirst) await compete(patch.ruleId);
            return rule;
          };
          return db;
        }
      });
      const uow = createIdempotentUnitOfWork(transactions);
      const chapters = createTestChapterService(
        fakeGit.port,
        testConflictCurrent,
        uow.withIdempotentUnitOfWork,
        transactions.withTenantTransaction
      );
      const rules = createRuleService({ ...transactions, ...uow, toRuleSnapshot: (row) => row });
      const write = () => fixture.execute(chapters);
      const patch = () =>
        rules.patchRule(ctx, mkReq(), { chapterId, ruleId, revision: 1, detailedOutline: "侧栏改写" });
      let first;
      try {
        first = await (patchFirst ? patch() : write());
      } finally {
        await pending;
      }
      if (!pending) throw new Error("未观察到竞争事务");
      const [saved, written] = patchFirst ? [first, await pending] : [await pending, first];
      expect(saved).toMatchObject({ id: ruleId, revision: 2, detailedOutline: "侧栏改写" });
      expect(await withTenantTransaction(ctx, (db) => db.rules.findRuleById(ruleId))).toEqual(saved);
      const after = await mustReadChapter(ctx, chapterId);
      const registered = await versions();
      expect(fakeGit.putCount()).toBe(puts + (noChange ? 0 : 1));
      expect(await chapterEventKinds(ctx, chapterId)).not.toContain("review.auto_requested");
      if (patchFirst) {
        expect(written).toMatchObject({ code: "review.intent_requires_review" });
        expect(after).toEqual(before);
        expect(registered).toEqual(original);
        expect(await write()).toMatchObject({ replayed: true, responseStatus: 422 });
      } else {
        expect(written).toMatchObject({ replayed: false, result: { chapter: after } });
        expect(after.draftContentTemp).toBeNull();
        expect(registered.items).toHaveLength(original.items.length + (noChange ? 0 : 1));
        expect(registered.items[0]?.gitRef).toBe(after.gitRef);
        expect(await write()).toMatchObject({ replayed: true, responseStatus: 201 });
      }
    }
  );

  it.each(["publish", "revert"] as const)("#329 %s 写 Git 后项目变为不可见，最终事务不提交", async (mode) => {
    const fixture = await seedReviewVersionWrite(mode, false);
    const { ctx, chapterId, projectId, before } = fixture;
    const commit = fakeGit.port.commitFile.bind(fakeGit.port);
    const versions = () =>
      withTenantTransaction(ctx, (db) => db.chapterVersions.listVersions(chapterId, { limit: 10 }));
    const events = await chapterEventKinds(ctx, chapterId);
    const original = await versions();
    const calls = fakeGit.putCount();
    const store = {
      ...fakeGit.port,
      commitFile: async (input: Parameters<typeof commit>[0]) => {
        const result = await commit(input);
        await client.system`UPDATE projects SET deleted_at=now() WHERE id=${projectId}`;
        return result;
      }
    };
    const target = createTestChapterService(store);
    const outcome = await fixture.execute(target).catch((err: unknown) => err);
    expect.soft(outcome).toMatchObject({ code: "chapter.not_found", httpStatus: 404 });
    expect.soft(await mustReadChapter(ctx, chapterId)).toEqual(before);
    expect.soft(await versions()).toEqual(original);
    expect.soft(await chapterEventKinds(ctx, chapterId)).toEqual(events);
    expect.soft(await fixture.execute(target)).toMatchObject({ replayed: true, responseStatus: 404 });
    expect(fakeGit.putCount()).toBe(calls + 1);
  });

  it.each(["publish", "revert"] as const)("%s 大写 Rule UUID 按同一冻结基线恢复", async (mode) => {
    const fixture = await seedReviewVersionWrite(mode, false, "rule");
    const first = await fixture.execute(service);
    expect(first.replayed).toBe(false);
    expect((await fixture.execute(service)).replayed).toBe(true);
    expect((await service.getChapterDetail(fixture.ctx, fixture.chapterId)).autoReview?.status).toBe(
      "queued"
    );
  });
  it.each([
    { mode: "publish", drift: false, fresh: false },
    { mode: "publish", drift: true, fresh: false },
    { mode: "publish", drift: false, fresh: true },
    { mode: "publish", drift: true, fresh: true },
    { mode: "revert", drift: false, fresh: false },
    { mode: "revert", drift: true, fresh: false }
  ] as const)(
    "$mode 在审版本的只读复用校验文件 SHA 与正文 drift=$drift fresh=$fresh",
    async ({ mode, drift, fresh }) => {
      // 无变化 revert 发起重审且保留草稿，两个 false 入口随后都确实有可用输入。
      const fixture = await seedReviewVersionWrite("revert", true);
      const { ctx, chapterId, projectId } = fixture;
      const content = "已审核基线正文";
      await service.saveDraft(ctx, {
        chapterId,
        expectedRevision: fixture.before.revision,
        expectedBaseGitRef: fixture.before.gitRef,
        expectedDraftRevision: fixture.before.draftRevision,
        draftSessionId: createUuidV7(),
        draftContentTemp: content
      });
      await fixture.execute(service);
      // 用数据库对照组独立固定来源，验证匹配时原只读保护仍生效。
      if (fresh)
        await client.system`UPDATE chapters SET draft_base_chapter_revision=revision WHERE id=${chapterId}`;
      const before = await service.getChapterDetail(ctx, chapterId);
      const { revision, draftRevision, gitRef } = before.chapter;
      if (gitRef === null || before.autoReview === undefined) throw new Error("缺少在审版本");
      if (drift) {
        // 模拟 Gitea 领先于 PG：即使 HEAD 最终有相同正文，文件的 commit 已变，不能当作当前在审版本。
        for (const body of ["中间稿", content]) {
          await fakeGit.port.commitFile({
            gitRepoPath: `repos/${projectId}`,
            filePath: "chapters/v01/ch001.md",
            content: body,
            contentHash: sha256Hex(body),
            message: "外部提交",
            author: { name: "test", email: "test@nm.local" }
          });
        }
      }
      const calls = fakeGit.commitFileCount();
      const events = await chapterEventKinds(ctx, chapterId);
      const write =
        mode === "publish"
          ? service.publish(
              ctx,
              mkReq(),
              pubCmd({ chapterId, chapterRevision: revision, draftRevision, baseGitRef: gitRef }),
              mkOpts("chapter.publish")
            )
          : service.revert(
              ctx,
              mkReq(),
              revCmd({ chapterId, chapterRevision: revision, targetSha: gitRef }),
              mkOpts("chapter.revert")
            );
      if (mode === "publish" && !fresh) {
        await expect(write).rejects.toMatchObject({
          code: "chapter.draft_base_conflict",
          params: { reason: "changed" }
        });
      } else if (drift) {
        await expect(write).rejects.toMatchObject({ code: "chapter.edit_not_allowed" });
      } else {
        await expect(write).resolves.toMatchObject({ replayed: false, result: { version: { gitRef } } });
      }
      const after = await service.getChapterDetail(ctx, chapterId);
      expect(after.chapter).toMatchObject({
        revision,
        gitRef,
        draftContentTemp: fresh && !drift ? null : content,
        draftRevision: draftRevision + (fresh && !drift ? 1 : 0)
      });
      expect(after.autoReview).toEqual(before.autoReview);
      expect(await chapterEventKinds(ctx, chapterId)).toEqual(events);
      expect(fakeGit.commitFileCount()).toBe(calls);
    }
  );

  it.each([
    { mode: "publish", retry: false },
    { mode: "revert", retry: false },
    { mode: "publish", retry: true },
    { mode: "revert", retry: true }
  ] as const)("$mode 合法上限的完整审核基线 retry=$retry", async ({ mode, retry }) => {
    const fixture = await seedReviewVersionWrite(mode, false);
    const intents = Array.from({ length: 20 }, () => ({
      id: createUuidV7(),
      kind: "suspense",
      summary: "悬念"
    }));
    // 5e-324 在入站 JSON 仅占 6 字节，PG 的 jsonb::text 会展开为数百字节。
    function fillObject(maxBytes: number, fields: Record<string, unknown>) {
      const object = { ...fields, numbers: [] as number[], padding: "" };
      const room = maxBytes - Buffer.byteLength(JSON.stringify(object));
      object.numbers = Array<number>(Math.floor(room / 7)).fill(Number.MIN_VALUE);
      object.padding = "x".repeat(maxBytes - Buffer.byteLength(JSON.stringify(object)));
      expect(Buffer.byteLength(JSON.stringify(object))).toBe(maxBytes);
      return object;
    }
    const rule = RuleCreateRequestSchema.parse({
      chapter_number: 1,
      detailed_outline: "章".repeat(2_000) + "\u0001".repeat(18_000),
      writing_constraints: fillObject(32 * 1024, {}),
      hook_design: fillObject(16 * 1024, { author_intents: intents })
    });
    const { ctx, chapterId, ruleId, command, opts } = fixture;
    const updated = await withTenantTransaction(ctx, (db) =>
      db.rules.updateRule({
        ruleId,
        expectedRevision: 1,
        detailedOutline: rule.detailed_outline,
        writingConstraints: rule.writing_constraints,
        hookDesign: rule.hook_design
      })
    );
    expect(updated?.revision).toBe(2);
    const expectedBasis = {
      v: 1,
      rule_id: ruleId,
      rule_revision: 2,
      detailed_outline: rule.detailed_outline,
      writing_constraints: rule.writing_constraints,
      hook_design: rule.hook_design,
      author_intent_ids: intents.map((intent) => intent.id)
    };
    const submit = (target = service) =>
      "targetSha" in command
        ? target.revert(ctx, mkReq(), { ...command, reviewRuleRevision: 2 }, opts)
        : target.publish(ctx, mkReq(), { ...command, reviewRuleRevision: 2 }, opts);
    const puts = fakeGit.putCount();
    if (retry) {
      const lostReply = createTestChapterService({
        getFile: fakeGit.port.getFile.bind(fakeGit.port),
        commitFile: async (input) => {
          await fakeGit.port.commitFile(input);
          throw new Error("模拟 Gitea 提交已落地但响应丢失");
        }
      });
      await expect(submit(lostReply)).rejects.toMatchObject({ code: "gitea.unavailable" });
      expect(fakeGit.putCount()).toBe(puts + 1);
      const changed = await withTenantTransaction(ctx, (db) =>
        db.rules.updateRule({
          ruleId,
          expectedRevision: 2,
          detailedOutline: "新稿",
          writingConstraints: {},
          hookDesign: {}
        })
      );
      expect(changed?.revision).toBe(3);
    }
    const result = await submit();
    if (result.replayed) throw new Error("首次成功应提交版本及审核请求");
    const stored = await client.system<{ basis: unknown; bytes: number }[]>`
      SELECT operation_context->'review_basis' AS basis, octet_length(operation_context::text) AS bytes
      FROM idempotency_keys WHERE tenant_id = ${ctx.tenantId} AND idempotency_key = ${opts.idempotencyKey}`;
    expect(stored[0]?.bytes).toBeGreaterThan(2 * 1024 * 1024);
    expect(stored[0]?.basis).toEqual(expectedBasis);
    expect(await latestEventPayload(ctx, chapterId, "review.auto_requested")).toHaveProperty(
      "review_basis",
      expectedBasis
    );
    await expect(submit()).resolves.toMatchObject({
      replayed: true,
      responseStatus: 201,
      responseBody: { sha: result.result.version.gitRef }
    });
    expect(fakeGit.putCount()).toBe(puts + 1);
    expect(
      (await chapterEventKinds(ctx, chapterId)).filter((kind) => kind === "review.auto_requested")
    ).toHaveLength(1);
  });

  it.each([
    { mode: "publish", noChange: false },
    { mode: "publish", noChange: true },
    { mode: "revert", noChange: false },
    { mode: "revert", noChange: true }
  ] as const)(
    "$mode noChange=$noChange 大写 UUID 原子落因果链并只在提交后唤醒",
    async ({ mode, noChange }) => {
      const fixture = await seedReviewVersionWrite(mode, noChange, "chapter");
      const beforeVersions = await withTenantTransaction(fixture.ctx, (db) =>
        db.chapterVersions.listVersions(fixture.chapterId, { limit: 20 })
      );
      const putsBefore = fakeGit.putCount();
      const wakes: string[] = [];
      const wakeFailures: string[] = [];
      const wakeService = createTestChapterService(
        fakeGit.port,
        testConflictCurrent,
        withIdempotentUnitOfWork,
        withTenantTransaction,
        fakeGit.port,
        allowAllContentSafetyService,
        {
          wake: async (requestId) => {
            const committed = await withTenantTransaction(fixture.ctx, (db) =>
              db.eventStore.findAutoReviewEventById(requestId)
            );
            expect(committed?.kind).toBe("review.auto_requested");
            wakes.push(requestId);
            throw new Error("模拟唤醒故障");
          }
        },
        (context) => {
          wakeFailures.push(context);
        }
      );
      const result = await fixture.execute(wakeService);
      if (result.replayed) throw new Error("应首次成功");
      const events = await withTenantTransaction(fixture.ctx, (db) =>
        db.eventStore.list({ entityRef: { kind: "chapter", id: fixture.chapterId }, limit: 100 })
      );
      const requests = events.filter((event) => event.kind === "review.auto_requested");
      expect(requests).toHaveLength(1);
      const request = requests[0];
      if (request === undefined) throw new Error("缺少自动审核请求");
      const cause = events.find((event) => event.eventId === request.causeEventId);
      expect(cause?.kind).toBe(
        noChange
          ? "chapter.review_resubmitted"
          : mode === "publish"
            ? "chapter.published"
            : "chapter.reverted"
      );
      expect(request.payload).toMatchObject({
        chapter_id: fixture.chapterId,
        chapter_revision: result.result.chapter.revision,
        git_ref: result.result.version.gitRef,
        requested_by_user_id: fixture.ctx.userId,
        source: mode === "publish" ? "author_publish" : "chapter_revert",
        review_basis: { rule_id: fixture.ruleId, rule_revision: 1, author_intent_ids: [] }
      });
      expect(wakes).toEqual([request.eventId]);
      expect(wakeFailures).toEqual(["auto_review.wake"]);
      expect((await service.getChapterDetail(fixture.ctx, fixture.chapterId)).autoReview).toMatchObject({
        request_id: request.eventId,
        status: "queued",
        source: mode === "publish" ? "author_publish" : "chapter_revert"
      });
      const afterVersions = await withTenantTransaction(fixture.ctx, (db) =>
        db.chapterVersions.listVersions(fixture.chapterId, { limit: 20 })
      );
      expect(afterVersions.items.length).toBe(beforeVersions.items.length + (noChange ? 0 : 1));
      expect(fakeGit.putCount()).toBe(putsBefore + (noChange ? 0 : 1));
      expect((await fixture.execute(wakeService)).replayed).toBe(true);
      expect(wakes).toHaveLength(1);
    }
  );

  it.each([
    { mode: "publish", noChange: false, target: "chapter.published" },
    { mode: "publish", noChange: false, target: "chapter.status_changed" },
    { mode: "publish", noChange: false, target: "review.auto_requested" },
    { mode: "publish", noChange: false, target: "success_snapshot" },
    { mode: "publish", noChange: true, target: "chapter.review_resubmitted" },
    { mode: "publish", noChange: true, target: "chapter.status_changed" },
    { mode: "publish", noChange: true, target: "review.auto_requested" },
    { mode: "publish", noChange: true, target: "success_snapshot" },
    { mode: "revert", noChange: false, target: "chapter.reverted" },
    { mode: "revert", noChange: false, target: "chapter.status_changed" },
    { mode: "revert", noChange: false, target: "review.auto_requested" },
    { mode: "revert", noChange: false, target: "success_snapshot" },
    { mode: "revert", noChange: true, target: "chapter.review_resubmitted" },
    { mode: "revert", noChange: true, target: "chapter.status_changed" },
    { mode: "revert", noChange: true, target: "review.auto_requested" },
    { mode: "revert", noChange: true, target: "success_snapshot" }
  ] as const)(
    "$mode noChange=$noChange 的 $target 回滚且 Rule 后改仍恢复首次快照",
    async ({ mode, noChange, target }) => {
      const fixture = await seedReviewVersionWrite(mode, noChange);
      const kindsBefore = await chapterEventKinds(fixture.ctx, fixture.chapterId);
      const versionsBefore = await withTenantTransaction(fixture.ctx, (db) =>
        db.chapterVersions.listVersions(fixture.chapterId, { limit: 20 })
      );
      const putsBefore = fakeGit.putCount();
      let wakeCount = 0;
      const injected: WithTenantTransaction = (tenantCtx, fn, options) =>
        withTenantTransaction(
          tenantCtx,
          (db) =>
            fn({
              ...db,
              eventStore: {
                append: (event) =>
                  event.kind === target
                    ? Promise.reject(new Error("injected review write failure"))
                    : db.eventStore.append(event),
                list: db.eventStore.list.bind(db.eventStore),
                findAutoReviewEventById: db.eventStore.findAutoReviewEventById.bind(db.eventStore),
                reconcileAutoReviewSettlement: db.eventStore.reconcileAutoReviewSettlement.bind(
                  db.eventStore
                ),
                listAutoReviewSettlements: db.eventStore.listAutoReviewSettlements.bind(db.eventStore)
              },
              idempotency: {
                readLegacyVersionResponse: db.idempotency.readLegacyVersionResponse.bind(db.idempotency),
                hasOperation: db.idempotency.hasOperation.bind(db.idempotency),
                begin: db.idempotency.begin.bind(db.idempotency),
                markSucceeded: (input) =>
                  target === "success_snapshot"
                    ? Promise.reject(new Error("injected success failure"))
                    : db.idempotency.markSucceeded(input),
                markFailedRetryable: db.idempotency.markFailedRetryable.bind(db.idempotency),
                markFailedFinal: db.idempotency.markFailedFinal.bind(db.idempotency)
              }
            }),
          options
        );
      const injectedUow = createIdempotentUnitOfWork({
        withTenantTransaction: injected
      }).withIdempotentUnitOfWork;
      const failing = createTestChapterService(
        fakeGit.port,
        testConflictCurrent,
        injectedUow,
        injected,
        fakeGit.port,
        allowAllContentSafetyService,
        {
          wake: () => {
            wakeCount += 1;
          }
        }
      );
      await expect(fixture.execute(failing)).rejects.toThrow();
      expect(wakeCount).toBe(0);
      expect(await mustReadChapter(fixture.ctx, fixture.chapterId)).toEqual(fixture.before);
      expect(await chapterEventKinds(fixture.ctx, fixture.chapterId)).toEqual(kindsBefore);
      const afterFailure = await withTenantTransaction(fixture.ctx, (db) =>
        db.chapterVersions.listVersions(fixture.chapterId, { limit: 20 })
      );
      expect(afterFailure.items).toEqual(versionsBefore.items);
      expect(fakeGit.putCount()).toBe(putsBefore + (noChange ? 0 : 1));
      const stored = await client.system<{ status: string; operation_context: unknown }[]>`
      select status, operation_context from idempotency_keys
      where tenant_id = ${fixture.ctx.tenantId} and idempotency_key = ${fixture.opts.idempotencyKey}`;
      expect(stored[0]).toMatchObject({
        status: "failed_retryable",
        operation_context: {
          chapter_id: fixture.chapterId,
          project_id: fixture.projectId,
          review_basis: { rule_id: fixture.ruleId, rule_revision: 1 }
        }
      });
      await withTenantTransaction(fixture.ctx, (db) =>
        db.rules.updateRule({
          ruleId: fixture.ruleId,
          expectedRevision: 1,
          detailedOutline: "恢复之前 Rule 已修改"
        })
      );
      const recovered = await fixture.execute(service);
      expect(recovered.replayed).toBe(false);
      expect(fakeGit.putCount()).toBe(putsBefore + (noChange ? 0 : 1));
      expect(await latestEventPayload(fixture.ctx, fixture.chapterId, "review.auto_requested")).toMatchObject(
        {
          review_basis: { rule_id: fixture.ruleId, rule_revision: 1, detailed_outline: "第1章细纲" }
        }
      );
      expect((await fixture.execute(service)).replayed).toBe(true);
    }
  );

  it.each(["publish", "revert"] as const)(
    "%s 的过期 Rule 与不重审门禁在任何 Gitea 访问前失败",
    async (mode) => {
      const fixture = await seedReviewVersionWrite(mode, false);
      await withTenantTransaction(fixture.ctx, (db) =>
        db.rules.updateRule({
          ruleId: fixture.ruleId,
          expectedRevision: 1,
          detailedOutline: "新意图"
        })
      );
      const getsBefore = fakeGit.getFileCount();
      const commitsBefore = fakeGit.commitFileCount();
      await expect(fixture.execute(service)).rejects.toMatchObject({ code: "rule.revision_conflict" });
      expect(fakeGit.getFileCount()).toBe(getsBefore);
      expect(fakeGit.commitFileCount()).toBe(commitsBefore);
      const noReview =
        mode === "publish"
          ? pubCmd({
              chapterId: fixture.chapterId,
              chapterRevision: fixture.before.revision,
              draftRevision: fixture.before.draftRevision,
              baseGitRef: fixture.before.gitRef
            })
          : revCmd({
              chapterId: fixture.chapterId,
              chapterRevision: fixture.before.revision,
              targetSha: (fixture.command as RevertChapterCommand).targetSha
            });
      const opts = mkOpts(mode === "publish" ? "chapter.publish" : "chapter.revert");
      const invoke = () =>
        mode === "publish"
          ? service.publish(fixture.ctx, mkReq(), noReview as PublishChapterCommand, opts)
          : service.revert(fixture.ctx, mkReq(), noReview as RevertChapterCommand, opts);
      await expect(invoke()).rejects.toMatchObject({ code: "review.intent_requires_review" });
      expect(fakeGit.getFileCount()).toBe(getsBefore);
      expect(fakeGit.commitFileCount()).toBe(commitsBefore);
      expect(await chapterEventKinds(fixture.ctx, fixture.chapterId)).not.toContain("review.auto_requested");
      expect(await invoke()).toMatchObject({
        replayed: true,
        responseStatus: 422,
        responseBody: { error_code: "review.intent_requires_review" }
      });
    }
  );

  it.each(["publish", "revert"] as const)("%s 旧在途记录缺快照必须在 Gitea 前 fail loud", async (mode) => {
    const fixture = await seedReviewVersionWrite(mode, false);
    await client.system`insert into idempotency_keys (
      id, tenant_id, user_id, operation_type, idempotency_key, request_hash, operation_context,
      status, response_status, response_body, error_code, expires_at
    ) values (
      ${createUuidV7()}, ${fixture.ctx.tenantId}, ${fixture.ctx.userId}, ${fixture.opts.operationType},
      ${fixture.opts.idempotencyKey}, ${computeRequestHash(fixture.opts.operationType, fixture.command)}, null,
      'failed_retryable', 503, '{"error_code":"gitea.unavailable","params":{}}'::jsonb,
      'gitea.unavailable', now() + interval '1 hour'
    )`;
    const getsBefore = fakeGit.getFileCount();
    const commitsBefore = fakeGit.commitFileCount();
    await expect(fixture.execute(service)).rejects.toThrow();
    expect(fakeGit.getFileCount()).toBe(getsBefore);
    expect(fakeGit.commitFileCount()).toBe(commitsBefore);
    const rows = await client.system<{ status: string }[]>`select status from idempotency_keys
      where tenant_id = ${fixture.ctx.tenantId} and idempotency_key = ${fixture.opts.idempotencyKey}`;
    expect(rows[0]?.status).toBe("failed_final");
    expect(await fixture.execute(service)).toMatchObject({ replayed: true, responseStatus: 500 });
  });

  it.each(["publish", "revert"] as const)("%s 缺最新报告时不得关闭重审", async (mode) => {
    const fixture = await seedReviewVersionWrite(mode, false);
    await client.system`update review_reports set deleted_at = now() where chapter_id = ${fixture.chapterId}`;
    const noReview =
      mode === "publish"
        ? pubCmd({
            chapterId: fixture.chapterId,
            chapterRevision: fixture.before.revision,
            draftRevision: fixture.before.draftRevision,
            baseGitRef: fixture.before.gitRef
          })
        : revCmd({
            chapterId: fixture.chapterId,
            chapterRevision: fixture.before.revision,
            targetSha: (fixture.command as RevertChapterCommand).targetSha
          });
    const opts = mkOpts(mode === "publish" ? "chapter.publish" : "chapter.revert");
    const getsBefore = fakeGit.getFileCount();
    const commitsBefore = fakeGit.commitFileCount();
    const pending =
      mode === "publish"
        ? service.publish(fixture.ctx, mkReq(), noReview as PublishChapterCommand, opts)
        : service.revert(fixture.ctx, mkReq(), noReview as RevertChapterCommand, opts);
    await expect(pending).rejects.toMatchObject({ code: "review.intent_requires_review" });
    expect(fakeGit.getFileCount()).toBe(getsBefore);
    expect(fakeGit.commitFileCount()).toBe(commitsBefore);
    expect(await chapterEventKinds(fixture.ctx, fixture.chapterId)).not.toContain("review.auto_requested");
  });

  it.each(["publish", "revert"] as const)("%s 遇到历史 all-null 报告时不得关闭重审", async (mode) => {
    const fixture = await seedReviewVersionWrite(mode, false);
    const legacyTx: WithTenantTransaction = (tenantCtx, fn, options) =>
      withTenantTransaction(
        tenantCtx,
        (db) =>
          fn({
            ...db,
            reviewReports: {
              insertReport: db.reviewReports.insertReport.bind(db.reviewReports),
              findReportById: db.reviewReports.findReportById.bind(db.reviewReports),
              lockReportForReviewDecision: db.reviewReports.lockReportForReviewDecision.bind(
                db.reviewReports
              ),
              listReportsByChapter: db.reviewReports.listReportsByChapter.bind(db.reviewReports),
              findLatestByChapter: async (projectId, chapterId) => {
                const report = await db.reviewReports.findLatestByChapter(projectId, chapterId);
                return report === null
                  ? null
                  : {
                      ...report,
                      reviewedRuleId: null,
                      reviewedRuleRevision: null,
                      reviewedAuthorIntentIds: null
                    };
              }
            }
          }),
        options
      );
    const legacy = createTestChapterService(
      fakeGit.port,
      testConflictCurrent,
      withIdempotentUnitOfWork,
      legacyTx
    );
    const noReview =
      mode === "publish"
        ? pubCmd({
            chapterId: fixture.chapterId,
            chapterRevision: fixture.before.revision,
            draftRevision: fixture.before.draftRevision,
            baseGitRef: fixture.before.gitRef
          })
        : revCmd({
            chapterId: fixture.chapterId,
            chapterRevision: fixture.before.revision,
            targetSha: (fixture.command as RevertChapterCommand).targetSha
          });
    const opts = mkOpts(mode === "publish" ? "chapter.publish" : "chapter.revert");
    const getsBefore = fakeGit.getFileCount();
    const pending =
      mode === "publish"
        ? legacy.publish(fixture.ctx, mkReq(), noReview as PublishChapterCommand, opts)
        : legacy.revert(fixture.ctx, mkReq(), noReview as RevertChapterCommand, opts);
    await expect(pending).rejects.toMatchObject({ code: "review.intent_requires_review" });
    expect(fakeGit.getFileCount()).toBe(getsBefore);
  });

  it.each(["publish", "revert"] as const)("%s 的报告意图集合不一致时不得关闭重审", async (mode) => {
    const fixture = await seedReviewVersionWrite(mode, false);
    await client.system`insert into review_reports (
      id, tenant_id, project_id, chapter_id, reviewed_chapter_revision, reviewed_git_ref,
      reviewed_rule_id, reviewed_rule_revision, reviewed_author_intent_ids,
      conclusion, overall_recommendation, issues, cross_chapter_signals, created_at
    ) values (
      ${createUuidV7()}, ${fixture.ctx.tenantId}, ${fixture.projectId}, ${fixture.chapterId},
      ${fixture.before.revision}, ${fixture.before.gitRef ?? "abcdef123"}, ${fixture.ruleId}, 1,
      array[${createUuidV7()}::uuid], 'pass', 'continue', '[]'::jsonb, '[]'::jsonb, '2099-01-01'::timestamptz
    )`;
    const command =
      mode === "publish"
        ? pubCmd({
            chapterId: fixture.chapterId,
            chapterRevision: fixture.before.revision,
            draftRevision: fixture.before.draftRevision,
            baseGitRef: fixture.before.gitRef
          })
        : revCmd({
            chapterId: fixture.chapterId,
            chapterRevision: fixture.before.revision,
            targetSha: (fixture.command as RevertChapterCommand).targetSha
          });
    const opts = mkOpts(mode === "publish" ? "chapter.publish" : "chapter.revert");
    const getsBefore = fakeGit.getFileCount();
    const commitsBefore = fakeGit.commitFileCount();
    const pending =
      mode === "publish"
        ? service.publish(fixture.ctx, mkReq(), command as PublishChapterCommand, opts)
        : service.revert(fixture.ctx, mkReq(), command as RevertChapterCommand, opts);
    await expect(pending).rejects.toMatchObject({ code: "review.intent_requires_review" });
    expect(fakeGit.getFileCount()).toBe(getsBefore);
    expect(fakeGit.commitFileCount()).toBe(commitsBefore);
  });

  it.each(["publish", "revert"] as const)("%s 成功 replay 不依赖之后仍可读取 Rule", async (mode) => {
    const fixture = await seedReviewVersionWrite(mode, false);
    const result = await fixture.execute(service);
    expect(result.replayed).toBe(false);
    await client.system`update rules set deleted_at = now() where id = ${fixture.ruleId}`;
    const getsBefore = fakeGit.getFileCount();
    const replay = await fixture.execute(service);
    expect(replay).toMatchObject({ replayed: true, responseStatus: 201 });
    expect(fakeGit.getFileCount()).toBe(getsBefore);
  });

  it.each(["publish", "revert"] as const)("%s 的终态 replay 不读取当前 Rule", async (mode) => {
    const fixture = await seedReviewVersionWrite(mode, false);
    await withTenantTransaction(fixture.ctx, (db) =>
      db.rules.updateRule({
        ruleId: fixture.ruleId,
        expectedRevision: 1,
        detailedOutline: "已经修改"
      })
    );
    await expect(fixture.execute(service)).rejects.toMatchObject({ code: "rule.revision_conflict" });
    let reads = 0;
    const guarded: WithTenantTransaction = (tenantCtx, fn, options) =>
      withTenantTransaction(
        tenantCtx,
        (db) =>
          fn({
            ...db,
            rules: {
              listRules: db.rules.listRules.bind(db.rules),
              findRuleById: () => {
                reads += 1;
                return Promise.reject(new Error("Rule read forbidden on replay"));
              },
              lockRuleForReviewBasis: db.rules.lockRuleForReviewBasis.bind(db.rules),
              insertRule: db.rules.insertRule.bind(db.rules),
              updateRule: db.rules.updateRule.bind(db.rules)
            }
          }),
        options
      );
    const replayService = createTestChapterService(
      fakeGit.port,
      testConflictCurrent,
      withIdempotentUnitOfWork,
      guarded
    );
    expect(await fixture.execute(replayService)).toMatchObject({ replayed: true, responseStatus: 409 });
    expect(reads).toBe(0);
  });
});

afterAll(async () => {
  await client.close();
});

async function seedTenant(): Promise<TenantContext> {
  const userId = createUuidV7();
  const tenantId = createUuidV7();
  await client.system`insert into users (id, email) values (${userId}, ${`${userId}@test.local`})`;
  await withSystemTransaction((sys) =>
    sys.tenants.insertTenantWithOwner({
      id: tenantId,
      name: `t-${tenantId.slice(0, 8)}`,
      ownerUserId: userId
    })
  );
  return { tenantId, userId };
}

// 章节需先有 project + 真实默认卷；直接经 repo 落 fixture（本测试聚焦 ChapterService）。
async function seedProject(ctx: TenantContext): Promise<ProjectId> {
  const id = createUuidV7();
  const defaultVolumeId = createUuidV7();
  const insert: ProjectInsert = {
    id,
    tenantId: ctx.tenantId,
    title: `p-${id}`,
    templateId: "xuanhuan",
    guidanceLevel: "balanced",
    autoAdvance: false,
    monthlyCostLimitMicrounits: 30_000_000,
    gitRepoPath: `repos/${id}`
  };
  await withTenantTransaction(ctx, async (db) => {
    await db.projects.insertProject(insert);
    await db.volumes.insertVolume({
      id: defaultVolumeId,
      tenantId: ctx.tenantId,
      projectId: id,
      volumeNumber: 1,
      title: "第一卷",
      goal: "",
      conflict: "",
      climax: "",
      hook: "",
      chapterRange: "[1,100001)",
      relatedPlotlines: [],
      metadata: {}
    });
  });
  defaultVolumeByProject.set(id, defaultVolumeId);
  return id;
}

function defaultVolumeId(projectId: ProjectId): VolumeId {
  const volumeId = defaultVolumeByProject.get(projectId);
  if (volumeId === undefined) throw new Error(`project ${projectId} 缺默认卷 fixture`);
  return volumeId;
}

async function seedVolume(ctx: TenantContext, projectId: ProjectId, volumeNumber: number): Promise<VolumeId> {
  const id = createUuidV7();
  await withTenantTransaction(ctx, (db) =>
    db.volumes.insertVolume({
      id,
      tenantId: ctx.tenantId,
      projectId,
      volumeNumber,
      title: `第${String(volumeNumber)}卷`,
      goal: "",
      conflict: "",
      climax: "",
      hook: "",
      chapterRange: "[1,100001)",
      relatedPlotlines: [],
      metadata: {}
    })
  );
  return id;
}

async function seedRule(
  ctx: TenantContext,
  projectId: ProjectId,
  volumeId: VolumeId,
  chapterNumber: number
): Promise<RuleId> {
  const id = createUuidV7();
  await withTenantTransaction(ctx, (db) =>
    db.rules.insertRule({
      id,
      tenantId: ctx.tenantId,
      projectId,
      volumeId,
      chapterNumber,
      detailedOutline: `第${String(chapterNumber)}章细纲`,
      writingConstraints: { pov: "limited" },
      hookDesign: { ending: "cliffhanger" }
    })
  );
  return id;
}

// 版本写既有回归聚焦 Git/事务语义；显式给每个夹具一份已审核的 Rule，满足新的 false 门禁。
async function seedReviewedRule(
  ctx: TenantContext,
  projectId: ProjectId,
  chapterId: ChapterId,
  chapterNumber: number
): Promise<RuleId> {
  const ruleId = await seedRule(ctx, projectId, defaultVolumeId(projectId), chapterNumber);
  await withTenantTransaction(ctx, (db) =>
    db.reviewReports.insertReport({
      id: createUuidV7(),
      tenantId: ctx.tenantId,
      projectId,
      chapterId,
      reviewedChapterRevision: 1,
      reviewedGitRef: "abcdef123",
      reviewedRuleId: ruleId,
      reviewedRuleRevision: 1,
      reviewedAuthorIntentIds: [],
      conclusion: "pass",
      overallRecommendation: "continue",
      issues: []
    })
  );
  reviewedRuleByChapter.set(chapterId, ruleId);
  return ruleId;
}

function mkReq(): RequestContext {
  return { requestId: createUuidV7(), traceId: createUuidV7(), startedAt: new Date() };
}
function mkCmd(projectId: ProjectId, chapterNumber: number, title: string): CreateChapterCommand {
  return { projectId, chapterNumber, title };
}
function mkOpts(operationType: OperationType): CommandContext {
  return { operationType, idempotencyKey: `${operationType}:${createUuidV7()}` };
}

// 建章节 + saveDraft 写 draft_content_temp（publish 正文来源）。返回 chapterId + 草稿保存后的 draftRevision（=2）。
async function seedChapterWithDraft(
  ctx: TenantContext,
  projectId: ProjectId,
  chapterNumber: number,
  draftContent: string
): Promise<{ chapterId: ChapterId; draftRevision: number }> {
  const out = await service.createChapter(
    ctx,
    mkReq(),
    mkCmd(projectId, chapterNumber, `第${String(chapterNumber)}章`),
    mkOpts("chapter.create")
  );
  if (out.replayed) throw new Error("应首次执行");
  const chapterId = out.result.id;
  await seedReviewedRule(ctx, projectId, chapterId, chapterNumber);
  const saved = await withTenantTransaction(ctx, (db) =>
    db.chapters.saveDraft({
      chapterId,
      draftContentTemp: draftContent,
      expectedRevision: 1,
      expectedBaseGitRef: null,
      expectedDraftRevision: 1, // 新章节初值 1
      draftSessionId: createUuidV7()
    })
  );
  return { chapterId, draftRevision: saved.draftRevision };
}

// 读章节现状（断言 git_ref / draft 收口用）。
function readChapter(ctx: TenantContext, chapterId: ChapterId) {
  return withTenantTransaction(ctx, (db) => db.chapters.findChapterById(chapterId));
}
// 该章节流的事件 kind 列表（断言 chapter.published / status_changed）。
async function chapterEventKinds(ctx: TenantContext, chapterId: ChapterId): Promise<string[]> {
  const events = await withTenantTransaction(ctx, (db) =>
    db.eventStore.list({ entityRef: { kind: "chapter", id: chapterId }, limit: 50 })
  );
  return events.map((e) => e.kind);
}
// 取该章节流某 kind 最新一条事件的 payload（断言 chapter.published / status_changed 载荷契约）。
async function latestEventPayload(ctx: TenantContext, chapterId: ChapterId, kind: string): Promise<unknown> {
  const events = await withTenantTransaction(ctx, (db) =>
    db.eventStore.list({ entityRef: { kind: "chapter", id: chapterId }, kind, limit: 10 })
  );
  return events[0]?.payload ?? null;
}
// 读章节并断言存在（避免 ! 非空断言）。
async function mustReadChapter(ctx: TenantContext, chapterId: ChapterId): Promise<ChapterRecord> {
  const ch = await readChapter(ctx, chapterId);
  if (ch === null) throw new Error("章节应存在");
  return ch;
}
// 用当前 revision 做一次状态迁移（走状态机，校验合法性）。
async function transitionChapter(
  ctx: TenantContext,
  chapterId: ChapterId,
  from: ChapterStatus,
  to: ChapterStatus
): Promise<void> {
  await withTenantTransaction(ctx, async (db) => {
    const ch = await db.chapters.findChapterById(chapterId);
    if (ch === null) throw new Error("章节应存在");
    const r = await db.chapters.updateChapterStatus({
      chapterId,
      fromStatus: from,
      toStatus: to,
      expectedRevision: ch.revision
    });
    if (r === null) throw new Error(`状态迁移失败 ${from}->${to}`);
  });
}
// publish 命令 builder：默认 chapterRevision=1 / draftRevision=2（seedChapterWithDraft 后的现状）。
function pubCmd(
  over: Readonly<{
    chapterId: ChapterId;
    chapterRevision?: number;
    draftRevision?: number;
    baseGitRef?: string | null;
    commitMessage?: string;
    submitForReview?: boolean;
    reviewRuleId?: RuleId;
    reviewRuleRevision?: number;
  }>
): PublishChapterCommand {
  const reviewRuleId = over.reviewRuleId ?? reviewedRuleByChapter.get(over.chapterId);
  return {
    chapterId: over.chapterId,
    chapterRevision: over.chapterRevision ?? 1,
    draftRevision: over.draftRevision ?? 2,
    baseGitRef: over.baseGitRef ?? null,
    commitMessage: over.commitMessage ?? "[author] edit: 测试",
    submitForReview: over.submitForReview ?? false,
    ...(over.submitForReview && reviewRuleId !== undefined
      ? { reviewRuleId, reviewRuleRevision: over.reviewRuleRevision ?? 1 }
      : {})
  };
}

// revert 命令 builder（A.11-P5）：必带 chapterRevision + targetSha；commitMessage / submitForReview 缺省。
function revCmd(
  over: Readonly<{
    chapterId: ChapterId;
    chapterRevision: number;
    targetSha: string;
    commitMessage?: string;
    submitForReview?: boolean;
    reviewRuleId?: RuleId;
    reviewRuleRevision?: number;
  }>
): RevertChapterCommand {
  const reviewRuleId = over.reviewRuleId ?? reviewedRuleByChapter.get(over.chapterId);
  return {
    chapterId: over.chapterId,
    chapterRevision: over.chapterRevision,
    targetSha: over.targetSha,
    commitMessage: over.commitMessage ?? "[author] revert: 测试",
    submitForReview: over.submitForReview ?? false,
    ...(over.submitForReview && reviewRuleId !== undefined
      ? { reviewRuleId, reviewRuleRevision: over.reviewRuleRevision ?? 1 }
      : {})
  };
}

// 发布一个新版本（P4 读测试用）：读现状 → saveDraft(content) → publish，自动用当前 revision/draft_revision/git_ref，
// 返回新版本 sha。串行调用即可堆出多版本（每版内容不同 → 不同 sha → 新 commit）。
async function publishContent(
  ctx: TenantContext,
  chapterId: ChapterId,
  content: string,
  message: string
): Promise<string> {
  const before = await mustReadChapter(ctx, chapterId);
  if (!reviewedRuleByChapter.has(chapterId))
    await seedReviewedRule(ctx, before.projectId, chapterId, before.chapterNumber);
  const saved = await withTenantTransaction(ctx, (db) =>
    db.chapters.saveDraft({
      chapterId,
      draftContentTemp: content,
      expectedRevision: before.revision,
      expectedBaseGitRef: before.gitRef,
      expectedDraftRevision: before.draftRevision,
      draftSessionId: createUuidV7()
    })
  );
  const out = await service.publish(
    ctx,
    mkReq(),
    {
      chapterId,
      chapterRevision: before.revision,
      draftRevision: saved.draftRevision,
      baseGitRef: before.gitRef,
      commitMessage: message,
      submitForReview: false
    },
    mkOpts("chapter.publish")
  );
  if (out.replayed) throw new Error("期望首次执行");
  return out.result.version.gitRef;
}

describe("A.08 ChapterService 真 PG", () => {
  defineDraftCleanupRaces(async () => {
    const ctx = await seedTenant();
    const projectId = await seedProject(ctx);
    const out = await service.createChapter(
      ctx,
      mkReq(),
      mkCmd(projectId, 1, "草稿竞争"),
      mkOpts("chapter.create")
    );
    if (out.replayed) throw new Error("创建章节意外重放");
    const chapterId = out.result.id;
    await seedReviewedRule(ctx, projectId, chapterId, 1);
    return { client, ctx, chapterId, store: fakeGit.port };
  });

  it("createChapter 首次缺省落库 + 同 key 用显式 null 重放命中", async () => {
    const ctx = await seedTenant();
    const projectId = await seedProject(ctx);
    const opts = mkOpts("chapter.create");

    const out1 = await service.createChapter(ctx, mkReq(), mkCmd(projectId, 1, "第一章"), opts);
    if (out1.replayed) throw new Error("期望首次执行（replayed=false）");
    expect(out1.result.chapterNumber).toBe(1);
    expect(out1.result.projectId).toBe(projectId);
    expect(out1.result.volumeId).toBe(defaultVolumeId(projectId));
    expect(out1.result.status).toBe("BACKLOG");

    const out2 = await service.createChapter(
      ctx,
      mkReq(),
      { ...mkCmd(projectId, 1, "第一章"), volumeId: null, ruleId: null },
      opts
    );
    expect(out2.replayed).toBe(true);
    if (out2.replayed) {
      expect(out2.responseStatus).toBe(201);
      expect(out2.responseBody).toEqual({ id: out1.result.id, chapter_number: 1, title: "第一章" });
    }
    const page = await service.listChapters(ctx, projectId, { limit: 50 });
    expect(page.items.length).toBe(1);

    const createdEvents = await withTenantTransaction(ctx, (db) =>
      db.eventStore.list({ entityRef: { kind: "chapter", id: out1.result.id }, limit: 10 })
    );
    expect(createdEvents).toHaveLength(1);
    expect(createdEvents[0]).toMatchObject({
      kind: "chapter.created",
      kindVersion: 2,
      payload: {
        chapter_id: out1.result.id,
        project_id: projectId,
        volume_id: defaultVolumeId(projectId),
        rule_id: null,
        chapter_number: 1,
        title: "第一章"
      }
    });
  });

  it("createChapter：0003 前省略可选字段的旧 hash 仍可按等价 null 语义 replay", async () => {
    const ctx = await seedTenant();
    const projectId = await seedProject(ctx);
    const volumeId = defaultVolumeId(projectId);
    const ruleId = await seedRule(ctx, projectId, volumeId, 43);
    const cases: readonly {
      readonly original: CreateChapterCommand;
      readonly retry: CreateChapterCommand;
    }[] = [
      {
        original: mkCmd(projectId, 41, "双省略"),
        retry: { ...mkCmd(projectId, 41, "双省略"), volumeId: null, ruleId: null }
      },
      {
        original: { ...mkCmd(projectId, 42, "省略规则"), volumeId },
        retry: { ...mkCmd(projectId, 42, "省略规则"), volumeId, ruleId: null }
      },
      {
        original: { ...mkCmd(projectId, 43, "省略卷"), ruleId },
        retry: { ...mkCmd(projectId, 43, "省略卷"), volumeId: null, ruleId }
      }
    ];

    for (const testCase of cases) {
      const opts = mkOpts("chapter.create");
      const first = await service.createChapter(ctx, mkReq(), testCase.original, opts);
      if (first.replayed) throw new Error("应首次执行");

      const legacyHash = computeRequestHash("chapter.create", testCase.original);
      const canonicalHash = computeRequestHash("chapter.create", {
        ...testCase.original,
        volumeId: testCase.original.volumeId ?? null,
        ruleId: testCase.original.ruleId ?? null
      });
      expect(legacyHash).not.toBe(canonicalHash);
      await client.system`
        update idempotency_keys
        set request_hash = ${legacyHash}
        where tenant_id = ${ctx.tenantId}
          and user_id = ${ctx.userId}
          and operation_type = 'chapter.create'
          and idempotency_key = ${opts.idempotencyKey}
      `;

      const replay = await service.createChapter(ctx, mkReq(), testCase.retry, opts);
      expect(replay).toMatchObject({ replayed: true, responseStatus: 201 });

      await expect(
        service.createChapter(ctx, mkReq(), { ...testCase.retry, title: "业务内容已改变" }, opts)
      ).rejects.toMatchObject({ code: "request.idempotency_conflict", httpStatus: 409 });
    }
  });

  it("createChapter：缺省/null 解析真实默认卷，显式卷原样落库，跨项目卷 → volume.not_found", async () => {
    const ctx = await seedTenant();
    const projectId = await seedProject(ctx);
    const otherProjectId = await seedProject(ctx);
    const explicitVolumeId = await seedVolume(ctx, projectId, 2);

    const omitted = await service.createChapter(
      ctx,
      mkReq(),
      mkCmd(projectId, 1, "缺省卷"),
      mkOpts("chapter.create")
    );
    const explicitNull = await service.createChapter(
      ctx,
      mkReq(),
      { ...mkCmd(projectId, 2, "空卷"), volumeId: null },
      mkOpts("chapter.create")
    );
    const explicit = await service.createChapter(
      ctx,
      mkReq(),
      { ...mkCmd(projectId, 3, "第二卷"), volumeId: explicitVolumeId },
      mkOpts("chapter.create")
    );
    if (omitted.replayed || explicitNull.replayed || explicit.replayed) {
      throw new Error("均应首次执行");
    }
    expect(omitted.result.volumeId).toBe(defaultVolumeId(projectId));
    expect(explicitNull.result.volumeId).toBe(defaultVolumeId(projectId));
    expect(explicit.result.volumeId).toBe(explicitVolumeId);

    const foreignVolumeId = defaultVolumeId(otherProjectId);
    await expect(
      service.createChapter(
        ctx,
        mkReq(),
        { ...mkCmd(projectId, 4, "错卷"), volumeId: foreignVolumeId },
        mkOpts("chapter.create")
      )
    ).rejects.toMatchObject({
      code: "volume.not_found",
      httpStatus: 404,
      params: { project_id: projectId, volume_id: foreignVolumeId }
    });
  });

  it("createChapter：合法 rule 进入 v2 事件；跨章/跨卷/跨项目 rule 均 → rule.not_found", async () => {
    const ctx = await seedTenant();
    const projectId = await seedProject(ctx);
    const volumeId = defaultVolumeId(projectId);
    const validRuleId = await seedRule(ctx, projectId, volumeId, 10);

    const valid = await service.createChapter(
      ctx,
      mkReq(),
      { ...mkCmd(projectId, 10, "合法规则"), ruleId: validRuleId },
      mkOpts("chapter.create")
    );
    if (valid.replayed) throw new Error("应首次执行");
    const createdPayload = await latestEventPayload(ctx, valid.result.id, "chapter.created");
    expect(createdPayload).toEqual({
      chapter_id: valid.result.id,
      project_id: projectId,
      volume_id: volumeId,
      rule_id: validRuleId,
      chapter_number: 10,
      title: "合法规则"
    });

    const wrongChapterRuleId = await seedRule(ctx, projectId, volumeId, 11);
    await expect(
      service.createChapter(
        ctx,
        mkReq(),
        { ...mkCmd(projectId, 12, "错章规则"), ruleId: wrongChapterRuleId },
        mkOpts("chapter.create")
      )
    ).rejects.toMatchObject({
      code: "rule.not_found",
      httpStatus: 404,
      params: { rule_id: wrongChapterRuleId }
    });

    const secondVolumeId = await seedVolume(ctx, projectId, 2);
    const wrongVolumeRuleId = await seedRule(ctx, projectId, secondVolumeId, 13);
    await expect(
      service.createChapter(
        ctx,
        mkReq(),
        { ...mkCmd(projectId, 13, "错卷规则"), ruleId: wrongVolumeRuleId },
        mkOpts("chapter.create")
      )
    ).rejects.toMatchObject({
      code: "rule.not_found",
      httpStatus: 404,
      params: { rule_id: wrongVolumeRuleId }
    });

    const otherProjectId = await seedProject(ctx);
    const wrongProjectRuleId = await seedRule(ctx, otherProjectId, defaultVolumeId(otherProjectId), 14);
    await expect(
      service.createChapter(
        ctx,
        mkReq(),
        { ...mkCmd(projectId, 14, "错项目规则"), ruleId: wrongProjectRuleId },
        mkOpts("chapter.create")
      )
    ).rejects.toMatchObject({
      code: "rule.not_found",
      httpStatus: 404,
      params: { rule_id: wrongProjectRuleId }
    });
  });

  it("createChapter：父项目不存在 / 跨租户 → project.not_found（不落库）", async () => {
    const ctxA = await seedTenant();
    const ctxB = await seedTenant();
    const projectA = await seedProject(ctxA);
    // B 拿 A 的 projectId 建章 → RLS 返 null → project.not_found
    await expect(
      service.createChapter(ctxB, mkReq(), mkCmd(projectA, 1, "x"), mkOpts("chapter.create"))
    ).rejects.toBeInstanceOf(DomainError);
    // 随机不存在 projectId
    await expect(
      service.createChapter(ctxA, mkReq(), mkCmd(createUuidV7(), 1, "x"), mkOpts("chapter.create"))
    ).rejects.toBeInstanceOf(DomainError);
  });

  it("章节号唯一冲突 → DomainError(final) 不落库；同 key 重放原 409", async () => {
    const ctx = await seedTenant();
    const projectId = await seedProject(ctx);
    await service.createChapter(ctx, mkReq(), mkCmd(projectId, 1, "第一章"), mkOpts("chapter.create"));

    const optsDup = mkOpts("chapter.create");
    await expect(
      service.createChapter(ctx, mkReq(), mkCmd(projectId, 1, "重复章号"), optsDup)
    ).rejects.toBeInstanceOf(DomainError);
    const page = await service.listChapters(ctx, projectId, { limit: 50 });
    expect(page.items.length).toBe(1);

    const replay = await service.createChapter(ctx, mkReq(), mkCmd(projectId, 1, "重复章号"), optsDup);
    expect(replay.replayed).toBe(true);
    if (replay.replayed) {
      expect(replay.responseStatus).toBe(409);
      expect(replay.responseBody).toEqual({
        error_code: "chapter.number_conflict",
        params: { chapter_number: 1 }
      });
    }
  });

  it("章节号永不复用：软删后同号再建仍 → number_conflict（全量唯一索引，code review #2）", async () => {
    const ctx = await seedTenant();
    const projectId = await seedProject(ctx);
    const out1 = await service.createChapter(
      ctx,
      mkReq(),
      mkCmd(projectId, 1, "第一章"),
      mkOpts("chapter.create")
    );
    if (out1.replayed) throw new Error("期望首次执行");
    // M1 软删未接通——用系统池直接置 deleted_at，模拟「未来软删该章节」。
    await client.system`update chapters set deleted_at = now() where id = ${out1.result.id}`;

    // 若沿用部分唯一索引（WHERE deleted_at IS NULL），软删后 1 号空出 → 这次会成功复用号（正是 #2 隐患：
    // 新章节在 git 路径上撞旧章节历史正文 / rules↔number 关联错指）。改全量唯一索引后号永不复用 → number_conflict(final)。
    const optsDup = mkOpts("chapter.create");
    await expect(
      service.createChapter(ctx, mkReq(), mkCmd(projectId, 1, "复用号"), optsDup)
    ).rejects.toBeInstanceOf(DomainError);

    // 同 key 重放原 409 → 证明落的是 number_conflict（含软删行的全量唯一索引命中）。
    const replay = await service.createChapter(ctx, mkReq(), mkCmd(projectId, 1, "复用号"), optsDup);
    expect(replay.replayed).toBe(true);
    if (replay.replayed) {
      expect(replay.responseStatus).toBe(409);
      expect(replay.responseBody).toEqual({
        error_code: "chapter.number_conflict",
        params: { chapter_number: 1 }
      });
    }

    // 活跃章节为 0（软删的不计、复用建失败未落新行）。
    const page = await service.listChapters(ctx, projectId, { limit: 50 });
    expect(page.items.length).toBe(0);
  });

  it("getChapter：不存在 / 跨租户 / 归属项目软删 → chapter.not_found", async () => {
    const ctxA = await seedTenant();
    const ctxB = await seedTenant();
    const projectId = await seedProject(ctxA);
    const out = await service.createChapter(
      ctxA,
      mkReq(),
      mkCmd(projectId, 1, "第一章"),
      mkOpts("chapter.create")
    );
    if (out.replayed) throw new Error("应首次执行");

    await expect(service.getChapter(ctxA, out.result.id)).resolves.toMatchObject({ id: out.result.id });
    await expect(service.getChapter(ctxB, out.result.id)).rejects.toBeInstanceOf(DomainError);
    await expect(service.getChapter(ctxA, createUuidV7())).rejects.toBeInstanceOf(DomainError);

    await withTenantTransaction(ctxA, (db) => db.projects.softDeleteProject(projectId));
    // 项目软删不级联章节行：这里锁死 getChapter 必须额外校验归属项目，而非只看 chapters.deleted_at。
    await expect(readChapter(ctxA, out.result.id)).resolves.toMatchObject({
      id: out.result.id,
      deletedAt: null
    });
    await expect(service.getChapter(ctxA, out.result.id)).rejects.toMatchObject({
      code: "chapter.not_found",
      httpStatus: 404,
      params: { chapter_id: out.result.id }
    });
  });

  it("getChapterWithContent：已发布读当前正文；git_ref=null/正文缺失/依赖失败使用稳定错误语义", async () => {
    const ctx = await seedTenant();
    const projectId = await seedProject(ctx);
    const plain = await service.createChapter(
      ctx,
      mkReq(),
      mkCmd(projectId, 1, "未发布章"),
      mkOpts("chapter.create")
    );
    if (plain.replayed) throw new Error("应首次执行");
    await expect(service.getChapterWithContent(ctx, plain.result.id)).rejects.toMatchObject({
      code: "gitea.version_not_found",
      httpStatus: 404,
      params: { chapter_id: plain.result.id, sha: null }
    });

    const content = "当前已发布正文";
    const { chapterId } = await seedChapterWithDraft(ctx, projectId, 2, content);
    const published = await service.publish(ctx, mkReq(), pubCmd({ chapterId }), mkOpts("chapter.publish"));
    if (published.replayed) throw new Error("应首次执行");
    await expect(service.getChapterWithContent(ctx, chapterId)).resolves.toMatchObject({
      chapter: { id: chapterId, gitRef: published.result.version.gitRef },
      content
    });

    fakeGit.setDown(true);
    try {
      await expect(service.getChapterWithContent(ctx, chapterId)).rejects.toMatchObject({
        code: "gitea.unavailable",
        httpStatus: 503
      });
    } finally {
      fakeGit.setDown(false);
    }

    const missingStore: GitContentStore = {
      getFile: () => Promise.resolve(null),
      commitFile: fakeGit.port.commitFile.bind(fakeGit.port)
    };
    const missingService = createTestChapterService(missingStore);
    await expect(missingService.getChapterWithContent(ctx, chapterId)).rejects.toMatchObject({
      code: "gitea.version_not_found",
      httpStatus: 404,
      params: { chapter_id: chapterId, sha: published.result.version.gitRef }
    });
  });

  it("listChapters 按章号升序；跨租户项目 → project.not_found", async () => {
    const ctxA = await seedTenant();
    const ctxB = await seedTenant();
    const projectId = await seedProject(ctxA);
    await service.createChapter(ctxA, mkReq(), mkCmd(projectId, 2, "第二章"), mkOpts("chapter.create"));
    await service.createChapter(ctxA, mkReq(), mkCmd(projectId, 1, "第一章"), mkOpts("chapter.create"));

    const page = await service.listChapters(ctxA, projectId, { limit: 50 });
    expect(page.items.map((c) => c.chapterNumber)).toEqual([1, 2]);
    // B 列 A 的项目 → project.not_found（而非空列表）
    await expect(service.listChapters(ctxB, projectId, { limit: 50 })).rejects.toBeInstanceOf(DomainError);
  });

  it("listChapters status/volume 组合过滤下 keyset 无重复漏项，cursor 使用固定完整 payload", async () => {
    const ctx = await seedTenant();
    const projectId = await seedProject(ctx);
    const volumeTwo = await seedVolume(ctx, projectId, 2);
    const createdIds: string[] = [];
    for (const chapterNumber of [1, 2, 3]) {
      const out = await service.createChapter(
        ctx,
        mkReq(),
        {
          ...mkCmd(projectId, chapterNumber, `第${String(chapterNumber)}章`),
          volumeId: chapterNumber === 3 ? defaultVolumeId(projectId) : volumeTwo
        },
        mkOpts("chapter.create")
      );
      if (out.replayed) throw new Error("应首次执行");
      createdIds.push(out.result.id);
    }
    const draftingId = createdIds[1];
    if (draftingId === undefined) throw new Error("缺章节 fixture");
    await client.system`update chapters set status = 'DRAFTING' where id = ${draftingId}`;

    const first = await service.listChapters(ctx, projectId, {
      limit: 1,
      status: "BACKLOG",
      volumeId: volumeTwo
    });
    expect(first.items.map((chapter) => chapter.chapterNumber)).toEqual([1]);
    expect(first.nextCursor).toBeNull();

    const volumePage = await service.listChapters(ctx, projectId, { limit: 1, volumeId: volumeTwo });
    const cursor = volumePage.nextCursor;
    if (cursor === null) throw new Error("同卷两章应有第二页");
    expect(JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"))).toMatchObject({
      v: 1,
      sort: "chapter_number_asc",
      chapter_number: 1,
      id: volumePage.items[0]?.id
    });
    const volumePageTwo = await service.listChapters(ctx, projectId, {
      limit: 1,
      volumeId: volumeTwo,
      cursor
    });
    const seen = [...volumePage.items, ...volumePageTwo.items].map((chapter) => chapter.id);
    expect(new Set(seen).size).toBe(2);
    expect([...seen].sort()).toEqual(createdIds.slice(0, 2).sort());
  });

  it("publish 首发：建 commit + 版本行 + chapter.published 事件 + 推进 git_ref / 清草稿，返 201", async () => {
    const ctx = await seedTenant();
    const projectId = await seedProject(ctx);
    const content = "第一章正文";
    const { chapterId } = await seedChapterWithDraft(ctx, projectId, 1, content);
    const beforeChapter = await mustReadChapter(ctx, chapterId);
    expect(beforeChapter.draftSessionId).not.toBeNull();
    expect(beforeChapter.draftUpdatedAt).toBeInstanceOf(Date);
    const before = fakeGit.putCount();

    const opts = mkOpts("chapter.publish");
    const out = await service.publish(
      ctx,
      mkReq(),
      pubCmd({ chapterId, commitMessage: "[author] edit: 首发" }),
      opts
    );
    if (out.replayed) throw new Error("期望首次执行（replayed=false）");
    expect(fakeGit.putCount() - before).toBe(1); // 文件不存在 → 创建 commit（首发）
    expect(out.result.version.source).toBe("author");
    // git_ref 按契约口径校验（GitRefSchema = 7-64 字符），不锁死 fake 的 64-hex 形态（真 Gitea SHA-1=40 hex，review #8）。
    expect(out.result.version.gitRef.length).toBeGreaterThanOrEqual(7);
    expect(out.result.version.gitRef.length).toBeLessThanOrEqual(64);

    const ch = await mustReadChapter(ctx, chapterId);
    expect(ch.gitRef).toBe(out.result.version.gitRef);
    expect(ch.revision).toBe(2); // publishGitRef +1
    expect(ch.draftContentTemp).toBeNull(); // 草稿清空
    expect(ch.draftSessionId).toBeNull();
    expect(ch.draftUpdatedAt).toBeNull();
    expect(ch.draftRevision).toBe(3); // saveDraft 后 2 → publishGitRef 推 → 3

    // chapter.published 事件 payload 契约（eventstore-spec §8.2 / §4.1，review #3）：逐字段断言，
    // 防 content_hash/change_size/idempotency_key 任一回归（如把 content_hash 误填 sha、change_size 算反）静默漏过。
    expect(await chapterEventKinds(ctx, chapterId)).toContain("chapter.published");
    expect(await latestEventPayload(ctx, chapterId, "chapter.published")).toEqual({
      git_ref: out.result.version.gitRef,
      idempotency_key: opts.idempotencyKey,
      commit_message: "[author] edit: 首发",
      content_hash: sha256Hex(content),
      change_size: content.length // 首发 = 正文长度（HEAD 不存在 → 减 0）
    });
    // 版本行落库
    const v = await withTenantTransaction(ctx, (db) =>
      db.chapterVersions.findByGitRef(chapterId, out.result.version.gitRef)
    );
    expect(v?.source).toBe("author");
  });

  it("publish 内容安全拦截：冻结 422 + 原子脱敏审计；首次与 replay 均零 Gitea 副作用", async () => {
    const ctx = await seedTenant();
    const projectId = await seedProject(ctx);
    const draft = "开头风险词扩展，结尾风险词";
    const { chapterId } = await seedChapterWithDraft(ctx, projectId, 1, draft);
    const safetyService = createContentSafetyService([
      { term: "风险词", severity: "critical", category: "test_critical" },
      { term: "风险词扩展", severity: "warning", category: "test_warning" }
    ]);
    const blockedService = createTestChapterService(
      fakeGit.port,
      testConflictCurrent,
      withIdempotentUnitOfWork,
      withTenantTransaction,
      fakeGit.port,
      safetyService
    );
    const command = pubCmd({ chapterId, commitMessage: "[author] edit: safety" });
    const opts = mkOpts("chapter.publish");
    const gitCallsBefore = fakeGit.commitFileCount();
    const expectedFailure = {
      error_code: "content_safety.blocked",
      params: { source: "commit", severity: "critical", blocked_terms_count: 2 },
      blocked_terms_truncated: false,
      blocked_terms: [
        {
          term: "风险词",
          severity: "critical",
          category: "test_critical",
          positions: [
            { start: 2, end: 5 },
            { start: 10, end: 13 }
          ]
        },
        {
          term: "风险词扩展",
          severity: "warning",
          category: "test_warning",
          positions: [{ start: 2, end: 7 }]
        }
      ]
    } as const;

    await expect(blockedService.publish(ctx, mkReq(), command, opts)).rejects.toMatchObject({
      name: "ContentSafetyDomainError",
      code: "content_safety.blocked",
      httpStatus: 422,
      params: expectedFailure.params,
      blockedTerms: expectedFailure.blocked_terms
    } satisfies Partial<ContentSafetyDomainError>);
    expect(fakeGit.commitFileCount()).toBe(gitCallsBefore);

    const afterFirst = await mustReadChapter(ctx, chapterId);
    expect(afterFirst).toMatchObject({ revision: 1, draftRevision: 2, gitRef: null });
    expect(afterFirst.draftContentTemp).toBe(draft);
    const versions = await withTenantTransaction(ctx, (db) =>
      db.chapterVersions.listVersions(chapterId, { limit: 10 })
    );
    expect(versions.items).toEqual([]);
    expect(await chapterEventKinds(ctx, chapterId)).not.toContain("chapter.published");
    expect(await latestEventPayload(ctx, chapterId, "content_safety.blocked")).toEqual({
      source: "commit",
      severity: "critical",
      blocked_terms_count: 2,
      blocked_terms_truncated: false,
      blocked_terms_summary: [
        {
          term_hash: sha256Hex("风险词"),
          category: "test_critical",
          severity: "critical",
          retained_occurrence_count: 2
        },
        {
          term_hash: sha256Hex("风险词扩展"),
          category: "test_warning",
          severity: "warning",
          retained_occurrence_count: 1
        }
      ]
    });

    await expect(blockedService.publish(ctx, mkReq(), command, opts)).resolves.toEqual({
      replayed: true,
      responseStatus: 422,
      responseBody: expectedFailure
    });
    expect(fakeGit.commitFileCount()).toBe(gitCallsBefore);
    const auditKinds = (await chapterEventKinds(ctx, chapterId)).filter(
      (kind) => kind === "content_safety.blocked"
    );
    expect(auditKinds).toHaveLength(1);
  });

  it("publish 内容安全 adapter 返回矛盾结果：fail closed 为 final 500，且不触发 Gitea", async () => {
    const ctx = await seedTenant();
    const projectId = await seedProject(ctx);
    const { chapterId } = await seedChapterWithDraft(ctx, projectId, 1, "待检查正文");
    const malformedSafetyService: ContentSafetyService = {
      check: () =>
        Promise.resolve({
          ok: true,
          blocked_terms: [
            {
              term: "风险词",
              severity: "critical",
              category: "test",
              positions: [{ start: 0, end: 3 }]
            }
          ]
        })
    };
    const malformedService = createTestChapterService(
      fakeGit.port,
      testConflictCurrent,
      withIdempotentUnitOfWork,
      withTenantTransaction,
      fakeGit.port,
      malformedSafetyService
    );
    const command = pubCmd({ chapterId, commitMessage: "[author] edit: malformed safety" });
    const opts = mkOpts("chapter.publish");
    const gitCallsBefore = fakeGit.commitFileCount();

    await expect(malformedService.publish(ctx, mkReq(), command, opts)).rejects.toBeInstanceOf(
      ContentSafetyResultContractError
    );
    expect(fakeGit.commitFileCount()).toBe(gitCallsBefore);
    expect(await chapterEventKinds(ctx, chapterId)).not.toContain("content_safety.blocked");
    await expect(malformedService.publish(ctx, mkReq(), command, opts)).resolves.toEqual({
      replayed: true,
      responseStatus: 500,
      responseBody: { error_code: "system.unknown", params: {} }
    });
  });

  it("publish 同 key 重放：不跑钩子（无新 commit）/ 不新增版本行，回 201 原快照", async () => {
    const ctx = await seedTenant();
    const projectId = await seedProject(ctx);
    const { chapterId } = await seedChapterWithDraft(ctx, projectId, 1, "正文A");
    const opts = mkOpts("chapter.publish");
    const cmd = pubCmd({ chapterId, commitMessage: "[author] edit: A" });

    const out1 = await service.publish(ctx, mkReq(), cmd, opts);
    if (out1.replayed) throw new Error("期望首次执行");
    const afterFirst = fakeGit.putCount();
    const afterFirstChapter = await mustReadChapter(ctx, chapterId);

    const out2 = await service.publish(ctx, mkReq(), cmd, opts); // 同 key 同 hash
    expect(out2.replayed).toBe(true);
    if (out2.replayed) {
      expect(out2.responseStatus).toBe(201);
      expect(out2.responseBody).toEqual({
        sha: out1.result.version.gitRef,
        source: "author",
        message: "[author] edit: A"
      });
    }
    expect(fakeGit.putCount()).toBe(afterFirst); // 钩子未跑（replay 命中）
    expect(await mustReadChapter(ctx, chapterId)).toMatchObject({
      draftRevision: afterFirstChapter.draftRevision,
      draftContentTemp: null,
      draftSources: null,
      draftSessionId: null,
      draftUpdatedAt: null
    });
  });

  it("无变化发布：内容 == 已发布版本 → 不新增版本/事件，但清草稿 + 不动主行，201", async () => {
    const ctx = await seedTenant();
    const projectId = await seedProject(ctx);
    const { chapterId } = await seedChapterWithDraft(ctx, projectId, 1, "稳定正文");
    const first = await service.publish(
      ctx,
      mkReq(),
      pubCmd({ chapterId, commitMessage: "[author] edit: v1" }),
      mkOpts("chapter.publish")
    );
    if (first.replayed) throw new Error("期望首次执行");
    const sha = first.result.version.gitRef;

    // 首发已清草稿；再写同样内容的草稿（draft_revision 现为 3）。
    const afterFirst = await mustReadChapter(ctx, chapterId);
    const saved = await withTenantTransaction(ctx, (db) =>
      db.chapters.saveDraft({
        chapterId,
        draftContentTemp: "稳定正文",
        expectedRevision: afterFirst.revision,
        expectedBaseGitRef: afterFirst.gitRef,
        expectedDraftRevision: afterFirst.draftRevision,
        draftSessionId: createUuidV7()
      })
    );
    const beforeNoChange = await mustReadChapter(ctx, chapterId);
    expect(beforeNoChange.draftSessionId).not.toBeNull();
    expect(beforeNoChange.draftUpdatedAt).toBeInstanceOf(Date);
    const putsBefore = fakeGit.putCount();

    const noopOpts = mkOpts("chapter.publish");
    const noopCommand = pubCmd({
      chapterId,
      chapterRevision: 2,
      draftRevision: saved.draftRevision,
      baseGitRef: sha
    });
    const out = await service.publish(ctx, mkReq(), noopCommand, noopOpts);
    if (out.replayed) throw new Error("期望首次执行（不同 key）");
    expect(fakeGit.putCount()).toBe(putsBefore); // 内容未变 → reused，无新 commit
    expect(out.result.version.gitRef).toBe(sha); // 复用本文件 last_commit_sha（review #4）

    const ch = await mustReadChapter(ctx, chapterId);
    expect(ch.draftContentTemp).toBeNull(); // 草稿仍被清（D10 / review #1）
    expect(ch.draftSessionId).toBeNull();
    expect(ch.draftUpdatedAt).toBeNull();
    expect(ch.draftRevision).toBe(saved.draftRevision + 1);
    expect(ch.gitRef).toBe(sha); // 主行 git_ref 不变
    expect(ch.revision).toBe(2); // 无变化短路不动主行 revision
    const publishedCount = (await chapterEventKinds(ctx, chapterId)).filter(
      (k) => k === "chapter.published"
    ).length;
    expect(publishedCount).toBe(1); // 无新 published 事件
    const idem = await client.system<{ resource_id: string | null }[]>`
      select resource_id
      from idempotency_keys
      where tenant_id = ${ctx.tenantId}
        and user_id = ${ctx.userId}
        and idempotency_key = ${noopOpts.idempotencyKey}
    `;
    expect(idem[0]?.resource_id).toBe(first.result.version.id); // #73：实际既有版本 ID，非本次未使用候选
    const eventsBeforeReplay = await chapterEventKinds(ctx, chapterId);
    expect((await service.publish(ctx, mkReq(), noopCommand, noopOpts)).replayed).toBe(true);
    expect((await mustReadChapter(ctx, chapterId)).draftRevision).toBe(ch.draftRevision);
    expect(await chapterEventKinds(ctx, chapterId)).toEqual(eventsBeforeReplay);
  });

  it.each([
    { mode: "normal", stale: "chapter" },
    { mode: "normal", stale: "draft" },
    { mode: "normal", stale: "git" },
    { mode: "no-change", stale: "chapter" },
    { mode: "no-change", stale: "draft" },
    { mode: "no-change", stale: "git" }
  ] as const)("$mode publish 的 $stale 最终围栏失配时不修改任何草稿字段", async ({ mode, stale }) => {
    const ctx = await seedTenant();
    const projectId = await seedProject(ctx);
    const { chapterId } = await seedChapterWithDraft(ctx, projectId, 1, "并发草稿");
    const before = await mustReadChapter(ctx, chapterId);
    const expected = {
      chapterId,
      expectedRevision: before.revision + (stale === "chapter" ? 1 : 0),
      expectedDraftRevision: before.draftRevision + (stale === "draft" ? 1 : 0),
      expectedBaseGitRef: stale === "git" ? "abcdef123" : before.gitRef
    };
    const result = await withTenantTransaction(ctx, (db) =>
      mode === "normal"
        ? db.chapters.publishGitRef({ ...expected, gitRef: "123456789" })
        : db.chapters.clearPublishedDraftIfCurrent(expected)
    );
    expect(result).toBeNull();
    expect(await mustReadChapter(ctx, chapterId)).toMatchObject({
      revision: before.revision,
      gitRef: before.gitRef,
      draftRevision: before.draftRevision,
      draftContentTemp: before.draftContentTemp,
      draftSessionId: before.draftSessionId,
      draftUpdatedAt: before.draftUpdatedAt
    });
  });

  it("#74 无变化 publish 的 effect→tx2 窗口发生主 revision 并发推进：返回 409 且绝不清草稿", async () => {
    const ctx = await seedTenant();
    const projectId = await seedProject(ctx);
    const { chapterId } = await seedChapterWithDraft(ctx, projectId, 1, "并发稳定正文");
    const first = await service.publish(
      ctx,
      mkReq(),
      pubCmd({ chapterId, commitMessage: "[author] edit: v1" }),
      mkOpts("chapter.publish")
    );
    if (first.replayed) throw new Error("期望首次执行");
    const beforeDraft = await mustReadChapter(ctx, chapterId);
    const saved = await withTenantTransaction(ctx, (db) =>
      db.chapters.saveDraft({
        chapterId,
        draftContentTemp: "并发稳定正文",
        expectedRevision: beforeDraft.revision,
        expectedBaseGitRef: beforeDraft.gitRef,
        expectedDraftRevision: beforeDraft.draftRevision,
        draftSessionId: createUuidV7()
      })
    );
    const before = await mustReadChapter(ctx, chapterId);
    const barrier = createCommitBarrierStore(fakeGit.port);
    const barrierService = createTestChapterService(barrier.port);
    const inFlight = barrierService.publish(
      ctx,
      mkReq(),
      pubCmd({
        chapterId,
        chapterRevision: before.revision,
        draftRevision: saved.draftRevision,
        baseGitRef: before.gitRef
      }),
      mkOpts("chapter.publish")
    );

    await barrier.effectCompleted;
    try {
      const moved = await withTenantTransaction(ctx, (db) =>
        db.chapters.updateChapterStatus({
          chapterId,
          fromStatus: before.status,
          toStatus: "DRAFTING",
          expectedRevision: before.revision
        })
      );
      expect(moved).not.toBeNull();
    } finally {
      barrier.release();
    }

    await expect(inFlight).rejects.toMatchObject({
      code: "chapter.revision_conflict",
      params: {
        expected_revision: before.revision,
        actual_revision: before.revision + 1
      }
    });
    const after = await mustReadChapter(ctx, chapterId);
    expect(after.draftContentTemp).toBe("并发稳定正文");
    expect(after.draftRevision).toBe(saved.draftRevision);
    expect(after.draftSessionId).toBe(before.draftSessionId);
    expect(after.draftUpdatedAt).toEqual(before.draftUpdatedAt);
    expect(after.gitRef).toBe(before.gitRef);
    expect((await chapterEventKinds(ctx, chapterId)).filter((k) => k === "chapter.published")).toHaveLength(
      1
    );
  });

  it("自愈：commit 已存在但无版本行（崩溃残留）→ 复用 SHA 补登版本行 + 事件（§3.5-③）", async () => {
    const ctx = await seedTenant();
    const projectId = await seedProject(ctx);
    const { chapterId } = await seedChapterWithDraft(ctx, projectId, 1, "自愈正文");
    // 模拟「上次 commit 成功但 tx2 回滚」：直接经 fake 提交该章节文件，PG 侧无版本行。
    const content = "自愈正文";
    const orphan = await fakeGit.port.commitFile({
      gitRepoPath: `repos/${projectId}`,
      filePath: "chapters/v01/ch001.md",
      content,
      contentHash: sha256Hex(content),
      message: "[author] edit: orphan",
      author: { name: "x", email: "x@nm.local" }
    });
    expect(orphan.reused).toBe(false);
    const putsBefore = fakeGit.putCount();

    const opts = mkOpts("chapter.publish");
    const out = await service.publish(
      ctx,
      mkReq(),
      pubCmd({ chapterId, commitMessage: "[author] edit: 自愈" }),
      opts
    );
    if (out.replayed) throw new Error("期望首次执行");
    expect(fakeGit.putCount()).toBe(putsBefore); // 复用 orphan commit，无新 commit
    expect(out.result.version.gitRef).toBe(orphan.sha); // 复用 SHA

    const v = await withTenantTransaction(ctx, (db) =>
      db.chapterVersions.findByGitRef(chapterId, orphan.sha)
    );
    expect(v).not.toBeNull(); // 版本行补登
    expect(await chapterEventKinds(ctx, chapterId)).toContain("chapter.published");
    // 自愈补登的 chapter.published：change_size 记 **null**（reused 复用 → HEAD 已是新正文，
    // 机械算成 0 会谎报「无变化」；诚实记未知，code review #3）。逐字段锁防回归。
    expect(await latestEventPayload(ctx, chapterId, "chapter.published")).toEqual({
      git_ref: orphan.sha,
      idempotency_key: opts.idempotencyKey,
      commit_message: "[author] edit: 自愈",
      content_hash: sha256Hex(content),
      change_size: null
    });
    expect((await mustReadChapter(ctx, chapterId)).gitRef).toBe(orphan.sha);
  });

  it("submit_for_review=true：USER_REVIEW → REVIEWING + chapter.status_changed 事件", async () => {
    const ctx = await seedTenant();
    const projectId = await seedProject(ctx);
    const created = await service.createChapter(
      ctx,
      mkReq(),
      mkCmd(projectId, 1, "第一章"),
      mkOpts("chapter.create")
    );
    if (created.replayed) throw new Error("应首次执行");
    const chapterId = created.result.id;
    await seedReviewedRule(ctx, projectId, chapterId, 1);
    // 走状态机到 USER_REVIEW（BACKLOG→DRAFTING→REVIEWING→USER_REVIEW），revision 1→4。
    await transitionChapter(ctx, chapterId, "BACKLOG", "DRAFTING");
    await transitionChapter(ctx, chapterId, "DRAFTING", "REVIEWING");
    await transitionChapter(ctx, chapterId, "REVIEWING", "USER_REVIEW");
    const saved = await withTenantTransaction(ctx, (db) =>
      db.chapters.saveDraft({
        chapterId,
        draftContentTemp: "审后修订正文",
        expectedRevision: 4,
        expectedBaseGitRef: null,
        expectedDraftRevision: 1,
        draftSessionId: createUuidV7()
      })
    );

    const out = await service.publish(
      ctx,
      mkReq(),
      pubCmd({
        chapterId,
        chapterRevision: 4,
        draftRevision: saved.draftRevision,
        submitForReview: true
      }),
      mkOpts("chapter.publish")
    );
    if (out.replayed) throw new Error("期望首次执行");
    expect(out.result.chapter.status).toBe("REVIEWING");
    const kinds = await chapterEventKinds(ctx, chapterId);
    expect(kinds).toContain("chapter.published");
    expect(kinds).toContain("chapter.status_changed");
    // 双自增账（全 publish 流程唯一双推 revision 分支，review #9）：revision 4→publishGitRef→5→status_change→6；
    // draftRevision 2→publishGitRef→3（状态迁移不动草稿锁）。锁死避免漏自增/expectedRevision 用错静默漏过。
    const ch = await mustReadChapter(ctx, chapterId);
    expect(ch.revision).toBe(6);
    expect(ch.draftRevision).toBe(3);
    expect(await latestEventPayload(ctx, chapterId, "chapter.status_changed")).toEqual({
      from_status: "USER_REVIEW",
      to_status: "REVIEWING"
    });
  });

  it("submit_for_review=true 但状态 BACKLOG 不可 → REVIEWING：chapter.invalid_transition，commit 前拒（无孤儿）", async () => {
    const ctx = await seedTenant();
    const projectId = await seedProject(ctx);
    const { chapterId } = await seedChapterWithDraft(ctx, projectId, 1, "正文");
    const putsBefore = fakeGit.putCount();
    await expect(
      service.publish(ctx, mkReq(), pubCmd({ chapterId, submitForReview: true }), mkOpts("chapter.publish"))
    ).rejects.toMatchObject({ code: "chapter.invalid_transition" });
    expect(fakeGit.putCount()).toBe(putsBefore); // 状态前置在 commit 前拒，无孤儿
    expect(await chapterEventKinds(ctx, chapterId)).not.toContain("chapter.published");
  });

  it("publish 三类冲突：精确 params + current，commit 前拒且 replay 冻结首次快照", async () => {
    const putsBefore = fakeGit.putCount();
    const cases = [
      {
        code: "chapter.revision_conflict" as const,
        command: (chapterId: ChapterId) => pubCmd({ chapterId, chapterRevision: 99 }),
        params: (chapterId: ChapterId) => ({
          chapter_id: chapterId,
          expected_revision: 99,
          actual_revision: 1
        })
      },
      {
        code: "chapter.draft_revision_conflict" as const,
        command: (chapterId: ChapterId) => pubCmd({ chapterId, draftRevision: 99 }),
        params: (chapterId: ChapterId) => ({
          chapter_id: chapterId,
          expected_revision: 99,
          actual_revision: 2
        })
      },
      {
        code: "chapter.git_ref_conflict" as const,
        command: (chapterId: ChapterId) => pubCmd({ chapterId, baseGitRef: "deadbeef0000" }),
        params: (chapterId: ChapterId) => ({
          chapter_id: chapterId,
          expected_git_ref: "deadbeef0000",
          actual_git_ref: null
        })
      }
    ];

    for (const scenario of cases) {
      const ctx = await seedTenant();
      const projectId = await seedProject(ctx);
      const { chapterId } = await seedChapterWithDraft(ctx, projectId, 1, "正文");
      const beforeFailure = await mustReadChapter(ctx, chapterId);
      const command = scenario.command(chapterId);
      const opts = mkOpts("chapter.publish");
      const current = {
        kind: scenario.code,
        chapter_id: chapterId,
        revision: 1,
        draft_revision: 2,
        git_ref: null
      };

      await expect(service.publish(ctx, mkReq(), command, opts)).rejects.toMatchObject({
        name: "ConflictDomainError",
        code: scenario.code,
        params: scenario.params(chapterId),
        current
      });
      expect(await mustReadChapter(ctx, chapterId)).toMatchObject({
        draftContentTemp: beforeFailure.draftContentTemp,
        draftSessionId: beforeFailure.draftSessionId,
        draftUpdatedAt: beforeFailure.draftUpdatedAt,
        draftRevision: beforeFailure.draftRevision
      });

      // 首次失败后改变 DB 现状；同 key replay 仍必须返回首次冻结的 current，不得重新读取成 draft_revision=3。
      await withTenantTransaction(ctx, (db) =>
        db.chapters.saveDraft({
          chapterId,
          draftContentTemp: "失败后的新草稿",
          expectedRevision: 1,
          expectedBaseGitRef: null,
          expectedDraftRevision: 2,
          draftSessionId: createUuidV7()
        })
      );
      const replay = await service.publish(ctx, mkReq(), command, opts);
      expect(replay).toEqual({
        replayed: true,
        responseStatus: 409,
        responseBody: { error_code: scenario.code, params: scenario.params(chapterId), current }
      });
    }

    expect(fakeGit.putCount()).toBe(putsBefore); // 三类冲突均预校验拒，无 commit
  });

  it("冲突 current mapper 抛错 → final system.unknown/500，replay 不再执行 mapper", async () => {
    const ctx = await seedTenant();
    const projectId = await seedProject(ctx);
    const { chapterId } = await seedChapterWithDraft(ctx, projectId, 1, "正文");
    let mapperCalls = 0;
    const mapperCause = new Error("mapper-bug");
    const mapperFailService = createTestChapterService(fakeGit.port, () => {
      mapperCalls += 1;
      throw mapperCause;
    });
    const command = pubCmd({ chapterId, chapterRevision: 99 });
    const opts = mkOpts("chapter.publish");

    let caught: unknown;
    try {
      await mapperFailService.publish(ctx, mkReq(), command, opts);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(DomainError);
    expect(caught).toMatchObject({ code: "system.unknown", httpStatus: 500, cause: mapperCause });
    expect(mapperCalls).toBe(1);

    await expect(mapperFailService.publish(ctx, mkReq(), command, opts)).resolves.toEqual({
      replayed: true,
      responseStatus: 500,
      responseBody: { error_code: "system.unknown", params: {} }
    });
    expect(mapperCalls).toBe(1);
  });

  it("publishGitRef 返回 null 但重读锁仍匹配 → final system.unknown/500，不伪造冲突", async () => {
    const ctx = await seedTenant();
    const projectId = await seedProject(ctx);
    const { chapterId } = await seedChapterWithDraft(ctx, projectId, 1, "正文");
    let mapperCalls = 0;

    // 用真实事务/Repository，只把 publishGitRef 的返回值故障注入为 null；随后 requireVisibleChapter 仍从真 PG
    // 读到三把锁完全匹配，精确命中 service 的内部不变量分支。
    const invariantTransaction: WithTenantTransaction = (tenantCtx, fn) =>
      withTenantTransaction(tenantCtx, (db) => {
        const chapters: ChapterRepository = {
          listChapters: db.chapters.listChapters.bind(db.chapters),
          findChapterById: db.chapters.findChapterById.bind(db.chapters),
          findRecentPublishedBefore: db.chapters.findRecentPublishedBefore.bind(db.chapters),
          insertChapter: db.chapters.insertChapter.bind(db.chapters),
          updateChapterStatus: db.chapters.updateChapterStatus.bind(db.chapters),
          lockChapterForReviewDecision: db.chapters.lockChapterForReviewDecision.bind(db.chapters),
          lockChapterForDraftWrite: db.chapters.lockChapterForDraftWrite.bind(db.chapters),
          discardDraftIfCurrent: db.chapters.discardDraftIfCurrent.bind(db.chapters),
          saveDraft: db.chapters.saveDraft.bind(db.chapters),
          publishGitRef: () => Promise.resolve(null),
          clearPublishedDraftIfCurrent: db.chapters.clearPublishedDraftIfCurrent.bind(db.chapters),
          lockChapterRevision: db.chapters.lockChapterRevision.bind(db.chapters),
          revertGitRef: db.chapters.revertGitRef.bind(db.chapters),
          transitionChapterState: db.chapters.transitionChapterState.bind(db.chapters)
        };
        return fn({ ...db, chapters });
      });
    const invariantUow = createIdempotentUnitOfWork({
      withTenantTransaction: invariantTransaction
    }).withIdempotentUnitOfWork;
    const invariantService = createTestChapterService(
      fakeGit.port,
      (code, chapter) => {
        mapperCalls += 1;
        return testConflictCurrent(code, chapter);
      },
      invariantUow,
      invariantTransaction
    );
    const command = pubCmd({ chapterId });
    const opts = mkOpts("chapter.publish");
    const putsBefore = fakeGit.putCount();

    await expect(invariantService.publish(ctx, mkReq(), command, opts)).rejects.toMatchObject({
      code: "system.unknown",
      httpStatus: 500,
      params: {}
    });
    expect(mapperCalls).toBe(0);
    expect(fakeGit.putCount()).toBe(putsBefore + 1); // 外部 commit 已发生；PG tx2 必须整体回滚。
    expect(await mustReadChapter(ctx, chapterId)).toMatchObject({
      revision: 1,
      draftRevision: 2,
      gitRef: null
    });
    expect(await chapterEventKinds(ctx, chapterId)).not.toContain("chapter.published");

    await expect(invariantService.publish(ctx, mkReq(), command, opts)).resolves.toEqual({
      replayed: true,
      responseStatus: 500,
      responseBody: { error_code: "system.unknown", params: {} }
    });
    expect(fakeGit.putCount()).toBe(putsBefore + 1);
  });

  it("publish 跨租户：B 发 A 的章节 → chapter.not_found，无 commit", async () => {
    const ctxA = await seedTenant();
    const ctxB = await seedTenant();
    const projectId = await seedProject(ctxA);
    const { chapterId } = await seedChapterWithDraft(ctxA, projectId, 1, "正文");
    const putsBefore = fakeGit.putCount();
    await expect(
      service.publish(ctxB, mkReq(), pubCmd({ chapterId }), mkOpts("chapter.publish"))
    ).rejects.toMatchObject({ code: "chapter.not_found" });
    expect(fakeGit.putCount()).toBe(putsBefore);
  });

  it("无变化发布 + submit_for_review=true：USER_REVIEW 内容未变也要迁 REVIEWING（review P1 回归）", async () => {
    const ctx = await seedTenant();
    const projectId = await seedProject(ctx);
    const created = await service.createChapter(
      ctx,
      mkReq(),
      mkCmd(projectId, 1, "第一章"),
      mkOpts("chapter.create")
    );
    if (created.replayed) throw new Error("应首次执行");
    const chapterId = created.result.id;
    await seedReviewedRule(ctx, projectId, chapterId, 1);
    // 走到 USER_REVIEW（revision 1→4），saveDraft 写内容（draftRevision 1→2）。
    await transitionChapter(ctx, chapterId, "BACKLOG", "DRAFTING");
    await transitionChapter(ctx, chapterId, "DRAFTING", "REVIEWING");
    await transitionChapter(ctx, chapterId, "REVIEWING", "USER_REVIEW");
    const stable = "稳定正文";
    await withTenantTransaction(ctx, (db) =>
      db.chapters.saveDraft({
        chapterId,
        draftContentTemp: stable,
        expectedRevision: 4,
        expectedBaseGitRef: null,
        expectedDraftRevision: 1,
        draftSessionId: createUuidV7()
      })
    );
    // 首次发布（submitForReview=false，仍停 USER_REVIEW）：revision 4→5、draftRevision 2→3、git_ref=sha。
    const first = await service.publish(
      ctx,
      mkReq(),
      pubCmd({ chapterId, chapterRevision: 4, draftRevision: 2, submitForReview: false }),
      mkOpts("chapter.publish")
    );
    if (first.replayed) throw new Error("期望首次执行");
    const sha = first.result.version.gitRef;
    expect((await mustReadChapter(ctx, chapterId)).status).toBe("USER_REVIEW");

    // 再写同样内容草稿（draftRevision 3→4），带 submit_for_review=true 再发布 → 无变化短路。
    await withTenantTransaction(ctx, (db) =>
      db.chapters.saveDraft({
        chapterId,
        draftContentTemp: stable,
        expectedRevision: 5,
        expectedBaseGitRef: sha,
        expectedDraftRevision: 3,
        draftSessionId: createUuidV7()
      })
    );
    const putsBefore = fakeGit.putCount();
    const out = await service.publish(
      ctx,
      mkReq(),
      pubCmd({ chapterId, chapterRevision: 5, draftRevision: 4, baseGitRef: sha, submitForReview: true }),
      mkOpts("chapter.publish")
    );
    if (out.replayed) throw new Error("期望首次执行（不同 key）");
    expect(fakeGit.putCount()).toBe(putsBefore); // 内容未变 → reused，无新 commit
    expect(out.result.version.gitRef).toBe(sha); // 复用既有版本 SHA（短路）
    // 关键：短路路径也兑现了状态迁移（修前此处会静默停在 USER_REVIEW）。
    expect(out.result.chapter.status).toBe("REVIEWING");
    const ch = await mustReadChapter(ctx, chapterId);
    expect(ch.status).toBe("REVIEWING");
    expect(ch.draftContentTemp).toBeNull(); // 草稿被清
    expect(ch.gitRef).toBe(sha); // 主行 git_ref 不变（短路不动）
    const kinds = await chapterEventKinds(ctx, chapterId);
    expect(kinds.filter((k) => k === "chapter.published").length).toBe(1); // 短路不新增 published
    expect(kinds).toContain("chapter.status_changed"); // 但迁移事件照发
  });

  it("publish 二次发布内容变更：change_size = 新长 − 旧长（锁 HEAD 非空分支 + 符号）", async () => {
    const ctx = await seedTenant();
    const projectId = await seedProject(ctx);
    const { chapterId } = await seedChapterWithDraft(ctx, projectId, 1, "短");
    const first = await service.publish(
      ctx,
      mkReq(),
      pubCmd({ chapterId, commitMessage: "[author] edit: v1" }),
      mkOpts("chapter.publish")
    );
    if (first.replayed) throw new Error("期望首次执行");
    // 写更长草稿再发布（chapterRevision=2, draftRevision=3, base=首发 sha）。
    const longer = "长得多的正文内容";
    await withTenantTransaction(ctx, (db) =>
      db.chapters.saveDraft({
        chapterId,
        draftContentTemp: longer,
        expectedRevision: 2,
        expectedBaseGitRef: first.result.version.gitRef,
        expectedDraftRevision: 3,
        draftSessionId: createUuidV7()
      })
    );
    const out = await service.publish(
      ctx,
      mkReq(),
      pubCmd({
        chapterId,
        chapterRevision: 2,
        draftRevision: 4,
        baseGitRef: first.result.version.gitRef,
        commitMessage: "[author] edit: v2"
      }),
      mkOpts("chapter.publish")
    );
    if (out.replayed) throw new Error("期望首次执行");
    const payload = await latestEventPayload(ctx, chapterId, "chapter.published");
    expect(payload).toMatchObject({
      content_hash: sha256Hex(longer),
      change_size: longer.length - "短".length // 正差值（HEAD 非空分支）
    });
  });

  it("chapter_versions 唯一 (chapter, git_ref) 撞车 → 仓层稳定 RepositoryConflictError", async () => {
    const ctx = await seedTenant();
    const projectId = await seedProject(ctx);
    const { chapterId } = await seedChapterWithDraft(ctx, projectId, 1, "正文");
    const sha = sha256Hex("dup-version-sha");
    const insertOnce = (): Promise<unknown> =>
      withTenantTransaction(ctx, (db) =>
        db.chapterVersions.insertVersion({
          id: createUuidV7(),
          tenantId: ctx.tenantId,
          projectId,
          chapterId,
          gitRef: sha,
          source: "author",
          note: null,
          createdByUserId: ctx.userId
        })
      );
    await insertOnce(); // 首插成功
    // 同 (tenant,project,chapter,git_ref) 再插 → 23505 → 仓层翻成稳定冲突码。
    await expect(insertOnce()).rejects.toBeInstanceOf(RepositoryConflictError);
    await expect(insertOnce()).rejects.toMatchObject({ code: "chapter.git_ref_conflict" });
  });

  it("publish insertVersion 23505：不伪造 409，final system.unknown/500 并回滚主行", async () => {
    const ctx = await seedTenant();
    const projectId = await seedProject(ctx);
    const { chapterId } = await seedChapterWithDraft(ctx, projectId, 1, "正文");
    const beforeFailure = await mustReadChapter(ctx, chapterId);
    const duplicateSha = sha256Hex("defensive-insert-version-conflict");
    await withTenantTransaction(ctx, (db) =>
      db.chapterVersions.insertVersion({
        id: createUuidV7(),
        tenantId: ctx.tenantId,
        projectId,
        chapterId,
        gitRef: duplicateSha,
        source: "author",
        note: null,
        createdByUserId: ctx.userId
      })
    );

    let commits = 0;
    const forcedDuplicateStore: GitContentStore = {
      getFile: fakeGit.port.getFile.bind(fakeGit.port),
      commitFile: () => {
        commits += 1;
        return Promise.resolve({
          sha: duplicateSha,
          reused: false,
          previousContentLength: null
        });
      }
    };
    const defensiveService = createTestChapterService(forcedDuplicateStore);
    const command = pubCmd({ chapterId });
    const opts = mkOpts("chapter.publish");

    let caught: unknown;
    try {
      await defensiveService.publish(ctx, mkReq(), command, opts);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(DomainError);
    expect(caught).toMatchObject({
      code: "system.unknown",
      httpStatus: 500,
      cause: { code: "chapter.git_ref_conflict" }
    });
    const after = await mustReadChapter(ctx, chapterId);
    expect(after).toMatchObject({
      revision: 1,
      draftRevision: 2,
      gitRef: null,
      draftContentTemp: beforeFailure.draftContentTemp,
      draftSessionId: beforeFailure.draftSessionId,
      draftUpdatedAt: beforeFailure.draftUpdatedAt
    });
    expect(await chapterEventKinds(ctx, chapterId)).not.toContain("chapter.published");

    await expect(defensiveService.publish(ctx, mkReq(), command, opts)).resolves.toEqual({
      replayed: true,
      responseStatus: 500,
      responseBody: { error_code: "system.unknown", params: {} }
    });
    expect(commits).toBe(1);
  });

  it.each([
    { mode: "normal", target: "event" },
    { mode: "normal", target: "idempotency" },
    { mode: "no-change", target: "idempotency" }
  ] as const)("$mode publish 的 $target 失败回滚全部草稿字段，同 key 可恢复", async ({ mode, target }) => {
    const ctx = await seedTenant();
    const projectId = await seedProject(ctx);
    const { chapterId } = await seedChapterWithDraft(ctx, projectId, 1, "事务草稿");
    if (mode === "no-change") {
      await service.publish(ctx, mkReq(), pubCmd({ chapterId }), mkOpts("chapter.publish"));
      const current = await mustReadChapter(ctx, chapterId);
      await withTenantTransaction(ctx, (db) =>
        db.chapters.saveDraft({
          chapterId,
          draftContentTemp: "事务草稿",
          expectedRevision: current.revision,
          expectedBaseGitRef: current.gitRef,
          expectedDraftRevision: current.draftRevision,
          draftSessionId: createUuidV7()
        })
      );
    }
    const before = await mustReadChapter(ctx, chapterId);
    const initialEvents = await chapterEventKinds(ctx, chapterId);
    const initialVersions = await withTenantTransaction(ctx, (db) =>
      db.chapterVersions.listVersions(chapterId, { limit: 10 })
    );
    const command = pubCmd({
      chapterId,
      chapterRevision: before.revision,
      draftRevision: before.draftRevision,
      baseGitRef: before.gitRef
    });
    const opts = mkOpts("chapter.publish");
    const commitsBefore = fakeGit.putCount();
    const injected: WithTenantTransaction = (tenantCtx, fn, options) =>
      withTenantTransaction(
        tenantCtx,
        (db) =>
          fn({
            ...db,
            eventStore: {
              append: (event) =>
                target === "event" && event.kind === "chapter.published"
                  ? Promise.reject(new Error("injected publish event failure"))
                  : db.eventStore.append(event),
              list: db.eventStore.list.bind(db.eventStore),
              findAutoReviewEventById: db.eventStore.findAutoReviewEventById.bind(db.eventStore),
              reconcileAutoReviewSettlement: db.eventStore.reconcileAutoReviewSettlement.bind(db.eventStore),
              listAutoReviewSettlements: db.eventStore.listAutoReviewSettlements.bind(db.eventStore)
            },
            idempotency: {
              readLegacyVersionResponse: db.idempotency.readLegacyVersionResponse.bind(db.idempotency),
              hasOperation: db.idempotency.hasOperation.bind(db.idempotency),
              begin: db.idempotency.begin.bind(db.idempotency),
              markSucceeded: (input) =>
                target === "idempotency"
                  ? Promise.reject(new Error("injected success snapshot failure"))
                  : db.idempotency.markSucceeded(input),
              markFailedRetryable: db.idempotency.markFailedRetryable.bind(db.idempotency),
              markFailedFinal: db.idempotency.markFailedFinal.bind(db.idempotency)
            }
          }),
        options
      );
    const injectedUow = createIdempotentUnitOfWork({
      withTenantTransaction: injected
    }).withIdempotentUnitOfWork;
    const failingService = createTestChapterService(fakeGit.port, testConflictCurrent, injectedUow, injected);

    await expect(failingService.publish(ctx, mkReq(), command, opts)).rejects.toBeInstanceOf(Error);
    expect(await mustReadChapter(ctx, chapterId)).toMatchObject({
      revision: before.revision,
      gitRef: before.gitRef,
      draftRevision: before.draftRevision,
      draftContentTemp: before.draftContentTemp,
      draftSessionId: before.draftSessionId,
      draftUpdatedAt: before.draftUpdatedAt
    });
    expect(await chapterEventKinds(ctx, chapterId)).toEqual(initialEvents);
    const versionsAfter = await withTenantTransaction(ctx, (db) =>
      db.chapterVersions.listVersions(chapterId, { limit: 10 })
    );
    expect(versionsAfter.items).toEqual(initialVersions.items);
    expect(fakeGit.putCount()).toBe(commitsBefore + (mode === "normal" ? 1 : 0));
    const failedIdempotency = await client.system<{ status: string }[]>`
      select status from idempotency_keys
      where tenant_id = ${ctx.tenantId} and user_id = ${ctx.userId}
        and idempotency_key = ${opts.idempotencyKey}
    `;
    expect(failedIdempotency[0]?.status).toBe("failed_retryable");

    const recovered = await service.publish(ctx, mkReq(), command, opts);
    expect(recovered.replayed).toBe(false);
    expect(await mustReadChapter(ctx, chapterId)).toMatchObject({
      draftRevision: before.draftRevision + 1,
      draftContentTemp: null,
      draftSources: null,
      draftSessionId: null,
      draftUpdatedAt: null
    });
    expect(fakeGit.putCount()).toBe(commitsBefore + (mode === "normal" ? 1 : 0));
    const recoveredVersions = await withTenantTransaction(ctx, (db) =>
      db.chapterVersions.listVersions(chapterId, { limit: 10 })
    );
    expect(recoveredVersions.items).toHaveLength(initialVersions.items.length + (mode === "normal" ? 1 : 0));
    const recoveredEvents = await chapterEventKinds(ctx, chapterId);
    expect(recoveredEvents.filter((kind) => kind === "chapter.published")).toHaveLength(1);
    expect((await service.publish(ctx, mkReq(), command, opts)).replayed).toBe(true);
    expect(await chapterEventKinds(ctx, chapterId)).toEqual(recoveredEvents);
  });

  // ── A.11-P4 版本读 ──────────────────────────────────────────────────────────
  it("listVersions：多版本 created_at 倒序 + 拼 Gitea commit message + 游标分页", async () => {
    const ctx = await seedTenant();
    const projectId = await seedProject(ctx);
    const created = await service.createChapter(
      ctx,
      mkReq(),
      mkCmd(projectId, 1, "第一章"),
      mkOpts("chapter.create")
    );
    if (created.replayed) throw new Error("应首次执行");
    const chapterId = created.result.id;
    // 串行发三版（内容各异 → 三个不同 commit），记录 sha → message 期望。
    const sha1 = await publishContent(ctx, chapterId, "正文 v1", "[author] edit: m1");
    const sha2 = await publishContent(ctx, chapterId, "正文 v2", "[author] edit: m2");
    const sha3 = await publishContent(ctx, chapterId, "正文 v3", "[author] edit: m3");
    const messages = new Map([
      [sha1, "[author] edit: m1"],
      [sha2, "[author] edit: m2"],
      [sha3, "[author] edit: m3"]
    ]);
    const authoritative = await withTenantTransaction(ctx, (db) =>
      db.chapterVersions.listVersions(chapterId, { limit: 50 })
    );
    const expectedRefs = authoritative.items.map((item) => item.gitRef);
    expect(expectedRefs).toHaveLength(3);
    expect(new Set(expectedRefs)).toEqual(new Set(messages.keys()));

    const all = await service.listVersions(ctx, chapterId, { limit: 50 });
    // 同毫秒版本按 SHA 而非插入顺序排列；消息仍须按 SHA 精确回填。
    expect(all.items.map((i) => i.version.gitRef)).toEqual(expectedRefs);
    expect(all.items.map((i) => i.commitMessage)).toEqual(expectedRefs.map((sha) => messages.get(sha)));
    expect(all.items.every((i) => i.version.source === "author")).toBe(true);

    // 游标分页须与 PG 权威顺序一致，包括同毫秒的 SHA 次级排序。
    const page1 = await service.listVersions(ctx, chapterId, { limit: 2 });
    expect(page1.items.map((i) => i.version.gitRef)).toEqual(expectedRefs.slice(0, 2));
    expect(page1.nextCursor).not.toBeNull();
    const cursor = page1.nextCursor;
    if (cursor === null) throw new Error("应有 nextCursor");
    expect(JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"))).toMatchObject({
      v: 1,
      sort: "created_at_desc",
      created_at: page1.items[1]?.version.createdAt.toISOString(),
      sha: expectedRefs[1]
    });
    const page2 = await service.listVersions(ctx, chapterId, { limit: 2, cursor });
    expect(page2.items.map((i) => i.version.gitRef)).toEqual(expectedRefs.slice(2));
    expect(page2.items.map((i) => i.commitMessage)).toEqual(
      expectedRefs.slice(2).map((sha) => messages.get(sha))
    );
  });

  it("#87 listVersions：50 个登记版本夹 1 个孤儿时，逻辑 60 窗口仍补全所有 message", async () => {
    const ctx = await seedTenant();
    const projectId = await seedProject(ctx);
    const created = await service.createChapter(
      ctx,
      mkReq(),
      mkCmd(projectId, 1, "第一章"),
      mkOpts("chapter.create")
    );
    if (created.replayed) throw new Error("应首次执行");
    const chapterId = created.result.id;
    const repoPath = `repos/${projectId}`;
    const filePath = "chapters/v01/ch001.md";
    const expectedMessages = new Map<string, string>();

    const appendCommit = async (index: number, registered: boolean): Promise<string> => {
      const content = `max-page-version-${String(index)}`;
      const message = registered ? `[author] edit: max-page-${String(index)}` : "[author] edit: orphan";
      const commit = await fakeGit.port.commitFile({
        gitRepoPath: repoPath,
        filePath,
        content,
        contentHash: sha256Hex(content),
        message,
        author: { name: "分页测试", email: `${ctx.userId}@nm.local` }
      });
      if (registered) {
        expectedMessages.set(commit.sha, message);
        await withTenantTransaction(ctx, (db) =>
          db.chapterVersions.insertVersion({
            id: createUuidV7(),
            tenantId: ctx.tenantId,
            projectId,
            chapterId,
            gitRef: commit.sha,
            source: "author",
            note: null,
            createdByUserId: ctx.userId
          })
        );
      }
      return commit.sha;
    };

    for (let index = 1; index <= 49; index += 1) {
      await appendCommit(index, true);
    }
    await appendCommit(0, false); // 夹在第 49 与第 50 个登记版本之间，占用一格历史窗口。
    await appendCommit(50, true);

    const page = await service.listVersions(ctx, chapterId, { limit: 50 });
    expect(page.items).toHaveLength(50);
    expect(new Set(page.items.map((item) => item.version.gitRef))).toEqual(new Set(expectedMessages.keys()));
    for (const item of page.items) {
      expect(item.commitMessage).toBe(expectedMessages.get(item.version.gitRef));
    }
  });

  it("同事务版本按 SHA 逆于 Git 历史时，消息仍按各自 SHA 补全", async () => {
    const ctx = await seedTenant();
    const projectId = await seedProject(ctx);
    const created = await service.createChapter(
      ctx,
      mkReq(),
      mkCmd(projectId, 1, "第一章"),
      mkOpts("chapter.create")
    );
    if (created.replayed) throw new Error("应首次执行");
    const chapterId = created.result.id;
    const older = "f".repeat(64);
    const newer = "0".repeat(64);
    await withTenantTransaction(ctx, async (db) => {
      for (const gitRef of [older, newer]) {
        await db.chapterVersions.insertVersion({
          id: createUuidV7(),
          tenantId: ctx.tenantId,
          projectId,
          chapterId,
          gitRef,
          source: "author",
          note: null,
          createdByUserId: ctx.userId
        });
      }
    });
    const history = [
      { sha: newer, message: "新版本" },
      { sha: older, message: "旧版本" }
    ];
    const reader: GitHistoryReader = {
      listCommits: (_repo, _path, query) => {
        const start = history.findIndex((item) => item.sha === query.ref);
        return Promise.resolve(start < 0 ? [] : history.slice(start, start + query.limit));
      }
    };
    const tieService = createTestChapterService(
      fakeGit.port,
      testConflictCurrent,
      withIdempotentUnitOfWork,
      withTenantTransaction,
      reader
    );
    const page = await tieService.listVersions(ctx, chapterId, { limit: 50 });
    expect(page.items.map((item) => item.version.gitRef)).toEqual([older, newer]);
    expect(page.items[0]?.version.createdAt).toEqual(page.items[1]?.version.createdAt);
    expect(page.items.map((item) => item.commitMessage)).toEqual(["旧版本", "新版本"]);
  });

  it("listVersions：无版本 → 空列表，且不调 Gitea（listCommits 零调用）", async () => {
    const ctx = await seedTenant();
    const projectId = await seedProject(ctx);
    const created = await service.createChapter(
      ctx,
      mkReq(),
      mkCmd(projectId, 1, "第一章"),
      mkOpts("chapter.create")
    );
    if (created.replayed) throw new Error("应首次执行");
    const before = fakeGit.listCommitsCount();
    const page = await service.listVersions(ctx, created.result.id, { limit: 50 });
    expect(page.items).toEqual([]);
    expect(page.nextCursor).toBeNull();
    expect(fakeGit.listCommitsCount()).toBe(before); // 空页不碰 Gitea
  });

  it("listVersions：有版本但 Gitea 不可用 → gitea.unavailable", async () => {
    const ctx = await seedTenant();
    const projectId = await seedProject(ctx);
    const { chapterId } = await seedChapterWithDraft(ctx, projectId, 1, "正文");
    await service.publish(ctx, mkReq(), pubCmd({ chapterId }), mkOpts("chapter.publish"));
    fakeGit.setDown(true);
    try {
      await expect(service.listVersions(ctx, chapterId, { limit: 50 })).rejects.toMatchObject({
        code: "gitea.unavailable"
      });
    } finally {
      fakeGit.setDown(false); // 复位：共享 fakeGit 实例，勿污染后续用例
    }
  });

  it("getVersion：取正文 + message；未登记 sha / 跨租户 / Gitea 不可用", async () => {
    const ctxA = await seedTenant();
    const ctxB = await seedTenant();
    const projectId = await seedProject(ctxA);
    const created = await service.createChapter(
      ctxA,
      mkReq(),
      mkCmd(projectId, 1, "第一章"),
      mkOpts("chapter.create")
    );
    if (created.replayed) throw new Error("应首次执行");
    const chapterId = created.result.id;
    const sha = await publishContent(ctxA, chapterId, "正文内容C", "[author] edit: mc");

    const got = await service.getVersion(ctxA, chapterId, sha);
    expect(got.version.gitRef).toBe(sha);
    expect(got.content).toBe("正文内容C");
    expect(got.commitMessage).toBe("[author] edit: mc");

    // 未登记 sha（合法格式但无版本行）→ version_not_found（findByGitRef 兜底，commit 前不碰 Gitea）。
    await expect(service.getVersion(ctxA, chapterId, sha256Hex("nope"))).rejects.toMatchObject({
      code: "gitea.version_not_found"
    });
    // 跨租户 → chapter.not_found（RLS + service 双保险）。
    await expect(service.getVersion(ctxB, chapterId, sha)).rejects.toMatchObject({
      code: "chapter.not_found"
    });
    // 版本已登记但 Gitea 不可用 → gitea.unavailable。
    fakeGit.setDown(true);
    try {
      await expect(service.getVersion(ctxA, chapterId, sha)).rejects.toMatchObject({
        code: "gitea.unavailable"
      });
    } finally {
      fakeGit.setDown(false);
    }
  });

  it("#87 getVersion：正文与 message 并发启动", async () => {
    const ctx = await seedTenant();
    const projectId = await seedProject(ctx);
    const { chapterId } = await seedChapterWithDraft(ctx, projectId, 1, "正文");
    const sha = await publishContent(ctx, chapterId, "并发正文", "[author] edit: concurrent");
    let historyStarted = false;
    let fileObservedHistoryStarted = false;
    const contentStore: GitContentStore = {
      getFile: async () => {
        await Promise.resolve();
        fileObservedHistoryStarted = historyStarted;
        return { content: "并发正文", blobSha: "blob", lastCommitSha: sha };
      },
      commitFile: fakeGit.port.commitFile.bind(fakeGit.port)
    };
    const historyReader: GitHistoryReader = {
      listCommits: () => {
        historyStarted = true;
        return Promise.resolve([{ sha, message: "[author] edit: concurrent" }]);
      }
    };
    const concurrentService = createTestChapterService(
      contentStore,
      testConflictCurrent,
      withIdempotentUnitOfWork,
      withTenantTransaction,
      historyReader
    );

    await expect(concurrentService.getVersion(ctx, chapterId, sha)).resolves.toMatchObject({
      content: "并发正文",
      commitMessage: "[author] edit: concurrent"
    });
    expect(fileObservedHistoryStarted).toBe(true);
  });

  it("#87 getVersion：正文 404 与 message 失败同时发生时，version_not_found 优先", async () => {
    const ctx = await seedTenant();
    const projectId = await seedProject(ctx);
    const { chapterId } = await seedChapterWithDraft(ctx, projectId, 1, "正文");
    const sha = await publishContent(ctx, chapterId, "待丢失正文", "[author] edit: missing");
    let historyCalls = 0;
    const missingContentStore: GitContentStore = {
      getFile: () => Promise.resolve(null),
      commitFile: fakeGit.port.commitFile.bind(fakeGit.port)
    };
    const failingHistoryReader: GitHistoryReader = {
      listCommits: () => {
        historyCalls += 1;
        return Promise.reject(new Error("message endpoint down"));
      }
    };
    const priorityService = createTestChapterService(
      missingContentStore,
      testConflictCurrent,
      withIdempotentUnitOfWork,
      withTenantTransaction,
      failingHistoryReader
    );

    await expect(priorityService.getVersion(ctx, chapterId, sha)).rejects.toMatchObject({
      code: "gitea.version_not_found"
    });
    expect(historyCalls).toBe(1);
  });

  it("diffVersions：两版 unified diff 增删行；sha 不存在 → version_not_found", async () => {
    const ctx = await seedTenant();
    const projectId = await seedProject(ctx);
    const created = await service.createChapter(
      ctx,
      mkReq(),
      mkCmd(projectId, 1, "第一章"),
      mkOpts("chapter.create")
    );
    if (created.replayed) throw new Error("应首次执行");
    const chapterId = created.result.id;
    const base = await publishContent(ctx, chapterId, "line1\nline2\n", "[author] edit: v1");
    const head = await publishContent(ctx, chapterId, "line1\nline2 changed\nline3\n", "[author] edit: v2");

    const diff = await service.diffVersions(ctx, chapterId, base, head);
    expect(diff.baseSha).toBe(base);
    expect(diff.headSha).toBe(head);
    expect(diff.truncated).toBe(false);
    // 精确锁（toBe，非 >=）：line1\nline2 → line1\nline2 changed\nline3 = +2(line2 changed/line3) / -1(line2)。
    // 端到端唯一跑真算法的锁，松到只抓「归零」的 >= 会放过偏多/偏少回归（review P2）。
    expect(diff.addedLines).toBe(2);
    expect(diff.removedLines).toBe(1);
    expect(diff.diffUnified).toContain("line2 changed");

    // 任一 sha 不存在（Gitea 取不到正文）→ version_not_found。
    await expect(service.diffVersions(ctx, chapterId, base, sha256Hex("nope"))).rejects.toMatchObject({
      code: "gitea.version_not_found"
    });
  });

  it("getVersion：PG 有版本行但 Gitea 取不到正文（commit GC / ref 失效）→ gitea.version_not_found", async () => {
    const ctx = await seedTenant();
    const projectId = await seedProject(ctx);
    const { chapterId } = await seedChapterWithDraft(ctx, projectId, 1, "正文");
    // 直接登记一个版本行，其 git_ref 从未 commit 进 fake Gitea（模拟 commit 被 GC / ref 失效的残留登记）。
    const orphanSha = sha256Hex("registered-but-no-gitea-blob");
    await withTenantTransaction(ctx, (db) =>
      db.chapterVersions.insertVersion({
        id: createUuidV7(),
        tenantId: ctx.tenantId,
        projectId,
        chapterId,
        gitRef: orphanSha,
        source: "author",
        note: null,
        createdByUserId: ctx.userId
      })
    );
    // findByGitRef 命中（登记在册）→ 放行到事务外 getFile → 返 null（Gitea 无此 blob）→ file===null 分支。
    // 区别于「未登记 sha」用例（那条在 findByGitRef===null 兜底，commit 前不碰 Gitea）。
    await expect(service.getVersion(ctx, chapterId, orphanSha)).rejects.toMatchObject({
      code: "gitea.version_not_found"
    });
  });

  it("listVersions keyset tiebreaker：同事务多版本 created_at 全等 → 分页跨页不重不漏（git_ref 次级键）", async () => {
    const ctx = await seedTenant();
    const projectId = await seedProject(ctx);
    const created = await service.createChapter(
      ctx,
      mkReq(),
      mkCmd(projectId, 1, "第一章"),
      mkOpts("chapter.create")
    );
    if (created.replayed) throw new Error("应首次执行");
    const chapterId = created.result.id;
    // 同一事务插 3 行：now() 在单事务内恒定 → created_at 全等，排序 / 游标只能靠 git_ref 次级键决定次序。
    const shas = ["aaaa", "bbbb", "cccc"].map((s) => sha256Hex(s));
    await withTenantTransaction(ctx, async (db) => {
      for (const gitRef of shas) {
        await db.chapterVersions.insertVersion({
          id: createUuidV7(),
          tenantId: ctx.tenantId,
          projectId,
          chapterId,
          gitRef,
          source: "author",
          note: null,
          createdByUserId: ctx.userId
        });
      }
    });
    // limit=2 翻两页：拼接必须 == 全集（无重无漏）——keyset 不变量，不依赖 PG 排序与 JS sort 一致（避开 collation 假设）。
    const page1 = await service.listVersions(ctx, chapterId, { limit: 2 });
    expect(page1.items.length).toBe(2);
    expect(page1.nextCursor).not.toBeNull();
    const cursor = page1.nextCursor;
    if (cursor === null) throw new Error("应有 nextCursor");
    const page2 = await service.listVersions(ctx, chapterId, { limit: 2, cursor });
    const got = [...page1.items, ...page2.items].map((i) => i.version.gitRef);
    expect(new Set(got).size).toBe(3); // 跨页无重复
    expect([...got].sort()).toEqual([...shas].sort()); // 集合相等 → 无遗漏（若退化为只比 created_at 会重/漏）
  });

  // ── A.11-P5 revert ───────────────────────────────────────────────────────────
  it("revert 幸福路径：目标正文作新前向 commit + 版本行 source=revert + chapter.reverted 事件 + 保草稿", async () => {
    const ctx = await seedTenant();
    const projectId = await seedProject(ctx);
    const { chapterId } = await seedChapterWithDraft(ctx, projectId, 1, "占位");
    const contentA = "初稿正文"; // 4 字
    const shaA = await publishContent(ctx, chapterId, contentA, "[author] edit: A");
    const contentB = "二稿正文更长一些"; // 8 字（change_size 为负，锁符号）
    const shaB = await publishContent(ctx, chapterId, contentB, "[author] edit: B");
    // 发布后留一份未发布草稿，验 revert **不动草稿**（review #3 关键——与 publish 清草稿的本质区别）。
    const afterPub = await mustReadChapter(ctx, chapterId);
    const draftSaved = await withTenantTransaction(ctx, (db) =>
      db.chapters.saveDraft({
        chapterId,
        draftContentTemp: "未发布草稿",
        expectedRevision: afterPub.revision,
        expectedBaseGitRef: afterPub.gitRef,
        expectedDraftRevision: afterPub.draftRevision,
        draftSessionId: createUuidV7()
      })
    );
    const before = await mustReadChapter(ctx, chapterId);
    expect(before.draftSessionId).not.toBeNull();
    expect(before.draftUpdatedAt).toBeInstanceOf(Date);
    const putsBefore = fakeGit.putCount();
    const opts = mkOpts("chapter.revert");
    const command = revCmd({
      chapterId,
      chapterRevision: before.revision,
      targetSha: shaA,
      commitMessage: "[author] revert: 回到初稿"
    });

    const out = await service.revert(ctx, mkReq(), command, opts);
    if (out.replayed) throw new Error("期望首次执行（replayed=false）");
    expect(fakeGit.putCount() - putsBefore).toBe(1); // 目标内容 ≠ 当前 → 新前向 commit（非 git reset 回旧 sha）
    const newSha = out.result.version.gitRef;
    expect(out.result.version.source).toBe("revert");
    expect(newSha).not.toBe(shaA); // 新 commit
    expect(newSha).not.toBe(shaB);

    const ch = await mustReadChapter(ctx, chapterId);
    expect(ch.gitRef).toBe(newSha);
    expect(ch.revision).toBe(before.revision + 1); // revertGitRef +1
    // 关键：草稿原样保留——revert 操作发布线，与草稿正交（review #3）。
    expect(ch.draftContentTemp).toBe("未发布草稿");
    expect(ch.draftRevision).toBe(draftSaved.draftRevision); // draft_revision 不被推进
    expect(ch.draftSessionId).toBe(before.draftSessionId);
    expect(ch.draftUpdatedAt).toEqual(before.draftUpdatedAt);
    expect((await service.revert(ctx, mkReq(), command, opts)).replayed).toBe(true);
    expect(await mustReadChapter(ctx, chapterId)).toMatchObject({
      draftContentTemp: before.draftContentTemp,
      draftRevision: before.draftRevision,
      draftSessionId: before.draftSessionId,
      draftUpdatedAt: before.draftUpdatedAt
    });

    // chapter.reverted payload 逐字段（§6.2）：防 target_sha/from_git_ref/content_hash/change_size 任一回归。
    expect(await chapterEventKinds(ctx, chapterId)).toContain("chapter.reverted");
    expect(await latestEventPayload(ctx, chapterId, "chapter.reverted")).toEqual({
      git_ref: newSha,
      target_sha: shaA,
      from_git_ref: shaB,
      idempotency_key: opts.idempotencyKey,
      commit_message: "[author] revert: 回到初稿",
      content_hash: sha256Hex(contentA),
      change_size: contentA.length - contentB.length // 负值（回退到更短的初稿）
    });
    // 恢复出来的版本正文 == 目标初稿（getVersion 取新 commit 正文）。
    expect((await service.getVersion(ctx, chapterId, newSha)).content).toBe(contentA);
    // 版本行落库 source=revert。
    const v = await withTenantTransaction(ctx, (db) => db.chapterVersions.findByGitRef(chapterId, newSha));
    expect(v?.source).toBe("revert");
  });

  it("revert 内容安全拦截（#99）：黑名单扩充后回退含违禁词的历史版本 → 冻结 422 content_safety.revert_blocked + 脱敏审计 + 零 Gitea 写；首次与 replay 均零副作用", async () => {
    const ctx = await seedTenant();
    const projectId = await seedProject(ctx);
    const { chapterId } = await seedChapterWithDraft(ctx, projectId, 1, "占位");
    // 门禁上线/黑名单扩充**前**发布：用默认 allowAll service，含"风险词"的旧版本正常进 Gitea，成为 revert 目标。
    const targetContent = "开头风险词结尾"; // 风险词 位于 [2,5)
    const targetSha = await publishContent(ctx, chapterId, targetContent, "[author] edit: 旧版含违禁词");
    // 推进 HEAD 到干净版本（使 revert 到 targetSha 产生真新前向 commit，而非无变化短路 reused）。
    await publishContent(ctx, chapterId, "干净的第二版正文", "[author] edit: 干净版");
    const before = await mustReadChapter(ctx, chapterId);

    // 黑名单**现在**收录"风险词"：同一份 Gitea 里 revert 回旧版本必须被 L3 拦截，不能让违禁内容重回已发布线。
    const safetyService = createContentSafetyService([
      { term: "风险词", severity: "critical", category: "test_critical" }
    ]);
    const blockedService = createTestChapterService(
      fakeGit.port,
      testConflictCurrent,
      withIdempotentUnitOfWork,
      withTenantTransaction,
      fakeGit.port,
      safetyService
    );
    const command = revCmd({
      chapterId,
      chapterRevision: before.revision,
      targetSha,
      commitMessage: "[author] revert: 回到旧版"
    });
    const opts = mkOpts("chapter.revert");
    const commitsBefore = fakeGit.commitFileCount();
    const expectedFailure = {
      error_code: "content_safety.revert_blocked", // 关键：revert 专属码（≠ publish 的 content_safety.blocked），驱动前端差异化引导
      params: { source: "commit", severity: "critical", blocked_terms_count: 1 },
      blocked_terms_truncated: false,
      blocked_terms: [
        {
          term: "风险词",
          severity: "critical",
          category: "test_critical",
          positions: [{ start: 2, end: 5 }]
        }
      ]
    } as const;

    await expect(blockedService.revert(ctx, mkReq(), command, opts)).rejects.toMatchObject({
      name: "ContentSafetyDomainError",
      code: "content_safety.revert_blocked",
      httpStatus: 422,
      params: expectedFailure.params,
      blockedTerms: expectedFailure.blocked_terms
    } satisfies Partial<ContentSafetyDomainError>);
    // 命中在任何 Gitea 写之前终止：无新 commit（违禁内容未重回已发布线）。
    expect(fakeGit.commitFileCount()).toBe(commitsBefore);

    // 主行/发布线原样：revision 不推进、git_ref 仍指向干净 HEAD、无 chapter.reverted 事件。
    const afterFirst = await mustReadChapter(ctx, chapterId);
    expect(afterFirst.revision).toBe(before.revision);
    expect(afterFirst.gitRef).toBe(before.gitRef);
    expect(await chapterEventKinds(ctx, chapterId)).not.toContain("chapter.reverted");
    // 脱敏审计事件（term 仅留 SHA-256 hash），与 publish 拦截同形（source=commit）。
    expect(await latestEventPayload(ctx, chapterId, "content_safety.blocked")).toEqual({
      source: "commit",
      severity: "critical",
      blocked_terms_count: 1,
      blocked_terms_truncated: false,
      blocked_terms_summary: [
        {
          term_hash: sha256Hex("风险词"),
          category: "test_critical",
          severity: "critical",
          retained_occurrence_count: 1
        }
      ]
    });

    // 同 key 重放：冻结 422 + revert 专属码原样回放，且不重跑钩子（零新 commit）、审计不重复。
    await expect(blockedService.revert(ctx, mkReq(), command, opts)).resolves.toEqual({
      replayed: true,
      responseStatus: 422,
      responseBody: expectedFailure
    });
    expect(fakeGit.commitFileCount()).toBe(commitsBefore);
    const auditKinds = (await chapterEventKinds(ctx, chapterId)).filter(
      (kind) => kind === "content_safety.blocked"
    );
    expect(auditKinds).toHaveLength(1);
  });

  it("revert revision_conflict：精确 params + current，commit 前拒且 replay 冻结快照", async () => {
    const ctx = await seedTenant();
    const projectId = await seedProject(ctx);
    const { chapterId } = await seedChapterWithDraft(ctx, projectId, 1, "正文");
    const shaA = await publishContent(ctx, chapterId, "甲", "[author] edit: A");
    const putsBefore = fakeGit.putCount();
    const before = await mustReadChapter(ctx, chapterId);
    const command = revCmd({ chapterId, chapterRevision: 99, targetSha: shaA });
    const opts = mkOpts("chapter.revert");
    const current = testConflictCurrent("chapter.revision_conflict", before);
    await expect(service.revert(ctx, mkReq(), command, opts)).rejects.toMatchObject({
      name: "ConflictDomainError",
      code: "chapter.revision_conflict",
      params: {
        chapter_id: chapterId,
        expected_revision: 99,
        actual_revision: before.revision
      },
      current
    });
    await withTenantTransaction(ctx, (db) =>
      db.chapters.saveDraft({
        chapterId,
        draftContentTemp: "revert 失败后的新草稿",
        expectedRevision: before.revision,
        expectedBaseGitRef: before.gitRef,
        expectedDraftRevision: before.draftRevision,
        draftSessionId: createUuidV7()
      })
    );
    await expect(service.revert(ctx, mkReq(), command, opts)).resolves.toEqual({
      replayed: true,
      responseStatus: 409,
      responseBody: {
        error_code: "chapter.revision_conflict",
        params: {
          chapter_id: chapterId,
          expected_revision: 99,
          actual_revision: before.revision
        },
        current
      }
    });
    expect(fakeGit.putCount()).toBe(putsBefore); // 主行锁预校验在 commit 前拒
  });

  it("revert 目标 sha 不存在 → gitea.version_not_found，无 commit", async () => {
    const ctx = await seedTenant();
    const projectId = await seedProject(ctx);
    const { chapterId } = await seedChapterWithDraft(ctx, projectId, 1, "正文");
    await publishContent(ctx, chapterId, "甲", "[author] edit: A");
    const before = await mustReadChapter(ctx, chapterId);
    const putsBefore = fakeGit.putCount();
    await expect(
      service.revert(
        ctx,
        mkReq(),
        revCmd({ chapterId, chapterRevision: before.revision, targetSha: sha256Hex("从未提交的目标") }),
        mkOpts("chapter.revert")
      )
    ).rejects.toMatchObject({ code: "gitea.version_not_found" });
    expect(fakeGit.putCount()).toBe(putsBefore); // 目标正文取不到 → commit 前拒
  });

  it("revert targetSha 读网络失败 → gitea.unavailable 且幂等 **retryable**：同 key 恢复后重试重新执行成功（#41 保真点②回归守卫）", async () => {
    // 守卫 #41 的保真点②：revert 钩子取 targetSha 正文的 getFile 网络失败，必须归 idempotencyFinal:false（retryable）——
    // 该读与 commit 同属「副作用可能已发生」的 retryable 面，revert 内联 try 包装（**不**走 callGitea，那是 final）。
    // 断言用行为法：宕机→抛 503（幂等键落 failed_retryable）；恢复后同 key 同 hash 重试 reclaim→重新执行成功。
    // 若将来有人把该读误改成 callGitea（final），幂等键会是 failed_final、此处重试将**重放** 503 而非重跑 → 本用例失败拦住回归。
    const ctx = await seedTenant();
    const projectId = await seedProject(ctx);
    const { chapterId } = await seedChapterWithDraft(ctx, projectId, 1, "占位");
    const shaA = await publishContent(ctx, chapterId, "甲稿", "[author] edit: A"); // revert 目标
    await publishContent(ctx, chapterId, "乙稿内容更长", "[author] edit: B"); // 推进 HEAD，使 revert 到 shaA 产生真新 commit（非 reused）
    const before = await mustReadChapter(ctx, chapterId);
    const opts = mkOpts("chapter.revert");
    const cmd = revCmd({
      chapterId,
      chapterRevision: before.revision,
      targetSha: shaA,
      commitMessage: "[author] revert: retryable 用例"
    });
    const putsBefore = fakeGit.putCount();

    // ① Gitea 宕：钩子读 targetSha 正文时 getFile 抛通用 Error → 内联 retryable 包装成 gitea.unavailable(503)。
    fakeGit.setDown(true);
    await expect(service.revert(ctx, mkReq(), cmd, opts)).rejects.toMatchObject({
      code: "gitea.unavailable"
    });
    expect(fakeGit.putCount()).toBe(putsBefore); // 读阶段就抛，commit 未发生

    // ② Gitea 恢复 + 同 key 同 hash 重试：failed_retryable → reclaim → started → 钩子+业务重新执行成功（replayed=false）。
    fakeGit.setDown(false);
    const out = await service.revert(ctx, mkReq(), cmd, opts);
    if (out.replayed) {
      throw new Error("retryable 应重新执行而非重放上次失败——revert targetSha 读被误判为 final？");
    }
    expect(out.result.version.source).toBe("revert");
    expect(fakeGit.putCount() - putsBefore).toBe(1); // 恢复后真正 commit 一次
    expect(await chapterEventKinds(ctx, chapterId)).toContain("chapter.reverted");
  });

  it("revert 同 key 重放：不跑钩子（无新 commit）/ 不新增版本行，回 201 原快照", async () => {
    const ctx = await seedTenant();
    const projectId = await seedProject(ctx);
    const { chapterId } = await seedChapterWithDraft(ctx, projectId, 1, "占位");
    const shaA = await publishContent(ctx, chapterId, "甲稿", "[author] edit: A");
    await publishContent(ctx, chapterId, "乙稿内容", "[author] edit: B");
    const before = await mustReadChapter(ctx, chapterId);
    const opts = mkOpts("chapter.revert");
    const cmd = revCmd({
      chapterId,
      chapterRevision: before.revision,
      targetSha: shaA,
      commitMessage: "[author] revert: r1"
    });

    const out1 = await service.revert(ctx, mkReq(), cmd, opts);
    if (out1.replayed) throw new Error("期望首次执行");
    const afterFirst = fakeGit.putCount();

    const out2 = await service.revert(ctx, mkReq(), cmd, opts); // 同 key 同 hash
    expect(out2.replayed).toBe(true);
    if (out2.replayed) {
      expect(out2.responseStatus).toBe(201);
      expect(out2.responseBody).toEqual({
        sha: out1.result.version.gitRef,
        source: "revert",
        message: "[author] revert: r1"
      });
    }
    expect(fakeGit.putCount()).toBe(afterFirst); // 钩子未跑（replay 命中）
  });

  it("revert + submit_for_review=true：USER_REVIEW → REVIEWING + chapter.reverted + chapter.status_changed", async () => {
    const ctx = await seedTenant();
    const projectId = await seedProject(ctx);
    const created = await service.createChapter(
      ctx,
      mkReq(),
      mkCmd(projectId, 1, "第一章"),
      mkOpts("chapter.create")
    );
    if (created.replayed) throw new Error("应首次执行");
    const chapterId = created.result.id;
    await seedReviewedRule(ctx, projectId, chapterId, 1);
    // 走到 USER_REVIEW（编辑入口）。
    await transitionChapter(ctx, chapterId, "BACKLOG", "DRAFTING");
    await transitionChapter(ctx, chapterId, "DRAFTING", "REVIEWING");
    await transitionChapter(ctx, chapterId, "REVIEWING", "USER_REVIEW");
    const shaA = await publishContent(ctx, chapterId, "甲稿", "[author] edit: A");
    await publishContent(ctx, chapterId, "乙稿内容更长", "[author] edit: B");
    const before = await mustReadChapter(ctx, chapterId);

    const out = await service.revert(
      ctx,
      mkReq(),
      revCmd({ chapterId, chapterRevision: before.revision, targetSha: shaA, submitForReview: true }),
      mkOpts("chapter.revert")
    );
    if (out.replayed) throw new Error("期望首次执行");
    expect(out.result.version.source).toBe("revert");
    expect(out.result.chapter.status).toBe("REVIEWING");
    const kinds = await chapterEventKinds(ctx, chapterId);
    expect(kinds).toContain("chapter.reverted");
    expect(kinds).toContain("chapter.status_changed");
    // revertGitRef +1 后再 status 迁移 +1（唯一双自增分支）。
    expect((await mustReadChapter(ctx, chapterId)).revision).toBe(before.revision + 2);
    expect(await latestEventPayload(ctx, chapterId, "chapter.status_changed")).toEqual({
      from_status: "USER_REVIEW",
      to_status: "REVIEWING"
    });
  });

  it("revert 跨租户：B revert A 的章节 → chapter.not_found，无 commit", async () => {
    const ctxA = await seedTenant();
    const ctxB = await seedTenant();
    const projectId = await seedProject(ctxA);
    const { chapterId } = await seedChapterWithDraft(ctxA, projectId, 1, "正文");
    const shaA = await publishContent(ctxA, chapterId, "甲", "[author] edit: A");
    const before = await mustReadChapter(ctxA, chapterId);
    const putsBefore = fakeGit.putCount();
    await expect(
      service.revert(
        ctxB,
        mkReq(),
        revCmd({ chapterId, chapterRevision: before.revision, targetSha: shaA }),
        mkOpts("chapter.revert")
      )
    ).rejects.toMatchObject({ code: "chapter.not_found" });
    expect(fakeGit.putCount()).toBe(putsBefore);
  });

  it("revert 无变化短路：target 内容 == 当前 → 复用既有版本、无新 commit、**不动草稿**（与 publish D10 区分）", async () => {
    const ctx = await seedTenant();
    const projectId = await seedProject(ctx);
    const { chapterId } = await seedChapterWithDraft(ctx, projectId, 1, "占位");
    const shaA = await publishContent(ctx, chapterId, "稳定正文", "[author] edit: A");
    // 发布后写一份未发布草稿。
    const afterPub = await mustReadChapter(ctx, chapterId);
    const draftSaved = await withTenantTransaction(ctx, (db) =>
      db.chapters.saveDraft({
        chapterId,
        draftContentTemp: "保留草稿",
        expectedRevision: afterPub.revision,
        expectedBaseGitRef: afterPub.gitRef,
        expectedDraftRevision: afterPub.draftRevision,
        draftSessionId: createUuidV7()
      })
    );
    const before = await mustReadChapter(ctx, chapterId);
    expect(before.draftSessionId).not.toBeNull();
    expect(before.draftUpdatedAt).toBeInstanceOf(Date);
    const putsBefore = fakeGit.putCount();

    // 回退到 shaA，但 shaA 内容 == 当前 HEAD → reused 短路。
    const command = revCmd({ chapterId, chapterRevision: before.revision, targetSha: shaA });
    const opts = mkOpts("chapter.revert");
    const out = await service.revert(ctx, mkReq(), command, opts);
    if (out.replayed) throw new Error("期望首次执行（不同 key）");
    expect(fakeGit.putCount()).toBe(putsBefore); // 内容未变 → 无新 commit
    expect(out.result.version.gitRef).toBe(shaA); // 复用既有版本 SHA
    // 复用的是既有 author 版本行（非伪造 source=revert 新行）——锁死短路返回身份（cov-4 加固）。
    expect(out.result.version.source).toBe("author");

    const ch = await mustReadChapter(ctx, chapterId);
    expect(ch.revision).toBe(before.revision); // 短路不动主行
    expect(ch.gitRef).toBe(shaA);
    // 关键：revert 短路也**不清草稿**（与 publish 的 D10「无变化仍清草稿」相反）。
    expect(ch.draftContentTemp).toBe("保留草稿");
    expect(ch.draftRevision).toBe(draftSaved.draftRevision);
    expect(ch.draftSessionId).toBe(before.draftSessionId);
    expect(ch.draftUpdatedAt).toEqual(before.draftUpdatedAt);
    expect((await service.revert(ctx, mkReq(), command, opts)).replayed).toBe(true);
    expect(await mustReadChapter(ctx, chapterId)).toMatchObject({
      draftContentTemp: before.draftContentTemp,
      draftRevision: before.draftRevision,
      draftSessionId: before.draftSessionId,
      draftUpdatedAt: before.draftUpdatedAt
    });
    // 短路不发 chapter.reverted。
    expect((await chapterEventKinds(ctx, chapterId)).filter((k) => k === "chapter.reverted").length).toBe(0);
  });

  it("#74 无变化 revert 的 effect→tx2 窗口发生主 revision 并发推进：返回 409，不拼旧版本假成功", async () => {
    const ctx = await seedTenant();
    const projectId = await seedProject(ctx);
    const { chapterId } = await seedChapterWithDraft(ctx, projectId, 1, "占位");
    const sha = await publishContent(ctx, chapterId, "revert 并发稳定正文", "[author] edit: A");
    const afterPublish = await mustReadChapter(ctx, chapterId);
    const saved = await withTenantTransaction(ctx, (db) =>
      db.chapters.saveDraft({
        chapterId,
        draftContentTemp: "revert 并发保留草稿",
        expectedRevision: afterPublish.revision,
        expectedBaseGitRef: afterPublish.gitRef,
        expectedDraftRevision: afterPublish.draftRevision,
        draftSessionId: createUuidV7()
      })
    );
    const before = await mustReadChapter(ctx, chapterId);
    const barrier = createCommitBarrierStore(fakeGit.port);
    const barrierService = createTestChapterService(barrier.port);
    const inFlight = barrierService.revert(
      ctx,
      mkReq(),
      revCmd({ chapterId, chapterRevision: before.revision, targetSha: sha }),
      mkOpts("chapter.revert")
    );

    await barrier.effectCompleted;
    try {
      const moved = await withTenantTransaction(ctx, (db) =>
        db.chapters.updateChapterStatus({
          chapterId,
          fromStatus: before.status,
          toStatus: "DRAFTING",
          expectedRevision: before.revision
        })
      );
      expect(moved).not.toBeNull();
    } finally {
      barrier.release();
    }

    await expect(inFlight).rejects.toMatchObject({
      code: "chapter.revision_conflict",
      params: {
        expected_revision: before.revision,
        actual_revision: before.revision + 1
      }
    });
    const after = await mustReadChapter(ctx, chapterId);
    expect(after.gitRef).toBe(sha);
    expect(after.draftContentTemp).toBe("revert 并发保留草稿");
    expect(after.draftRevision).toBe(saved.draftRevision);
    expect((await chapterEventKinds(ctx, chapterId)).filter((k) => k === "chapter.reverted")).toHaveLength(0);
  });

  it("revert + submit_for_review=true 但状态 BACKLOG 不可 → REVIEWING：chapter.invalid_transition，commit 前拒（无孤儿）", async () => {
    // cov-1：对称 publish 同款用例（chapter.test 643），锁死 revert 的 submit_for_review 状态前置在 commit 前拒。
    const ctx = await seedTenant();
    const projectId = await seedProject(ctx);
    const { chapterId } = await seedChapterWithDraft(ctx, projectId, 1, "正文");
    const shaA = await publishContent(ctx, chapterId, "甲", "[author] edit: A"); // 章节仍停 BACKLOG（publish 不迁状态）
    const before = await mustReadChapter(ctx, chapterId);
    const putsBefore = fakeGit.putCount();
    await expect(
      service.revert(
        ctx,
        mkReq(),
        revCmd({ chapterId, chapterRevision: before.revision, targetSha: shaA, submitForReview: true }),
        mkOpts("chapter.revert")
      )
    ).rejects.toMatchObject({ code: "chapter.invalid_transition" });
    expect(fakeGit.putCount()).toBe(putsBefore); // 状态前置在钩子读阶段拒，未触碰 Gitea（无孤儿）
    expect(await chapterEventKinds(ctx, chapterId)).not.toContain("chapter.reverted");
  });

  it("revert 崩溃自愈：reused=true 但无版本行（残留孤儿 commit）→ 复用 SHA 补登 source=revert 版本行 + 事件 + 保草稿（§3.5-③）", async () => {
    // cov-2：对称 publish 自愈用例（chapter.test 537），但额外锁死 revert 独有不变量——source=revert + **不动草稿**。
    const ctx = await seedTenant();
    const projectId = await seedProject(ctx);
    // seedChapterWithDraft 写 draft（draftRevision→2），从不发布 → PG git_ref=null、无版本行。
    const { chapterId, draftRevision } = await seedChapterWithDraft(ctx, projectId, 1, "未发布草稿");
    // 模拟「上次 revert 的 commit 成功但 tx2 回滚」：直接经 fake 提交目标正文，成为文件 HEAD，PG 侧无版本行。
    const targetContent = "目标历史正文";
    const orphan = await fakeGit.port.commitFile({
      gitRepoPath: `repos/${projectId}`,
      filePath: "chapters/v01/ch001.md",
      content: targetContent,
      contentHash: sha256Hex(targetContent),
      message: "[author] revert: orphan",
      author: { name: "x", email: "x@nm.local" }
    });
    expect(orphan.reused).toBe(false);
    const before = await mustReadChapter(ctx, chapterId);
    const putsBefore = fakeGit.putCount();

    // revert 到 orphan.sha：getFile(orphan.sha)=目标正文 == 当前 HEAD（orphan 即 HEAD）→ commitFile reused=true、
    // sha=orphan.sha；findByGitRef(orphan.sha)=null（PG 无版本行）→ fall-through 补登（非短路 return）。
    const opts = mkOpts("chapter.revert");
    const out = await service.revert(
      ctx,
      mkReq(),
      revCmd({
        chapterId,
        chapterRevision: before.revision,
        targetSha: orphan.sha,
        commitMessage: "[author] revert: 自愈"
      }),
      opts
    );
    if (out.replayed) throw new Error("期望首次执行");
    expect(fakeGit.putCount()).toBe(putsBefore); // 复用 orphan commit，无新 commit
    expect(out.result.version.gitRef).toBe(orphan.sha); // 复用 SHA
    expect(out.result.version.source).toBe("revert"); // 自愈补登的 source 是 revert（非 author）——revert 独有不变量

    const v = await withTenantTransaction(ctx, (db) =>
      db.chapterVersions.findByGitRef(chapterId, orphan.sha)
    );
    expect(v?.source).toBe("revert"); // 版本行补登且 source=revert
    expect(await chapterEventKinds(ctx, chapterId)).toContain("chapter.reverted"); // 自愈仍发事件
    // 自愈补登的 chapter.reverted：change_size 记 **null**（同 publish 自愈，code review #3）；逐字段锁防回归。
    expect(await latestEventPayload(ctx, chapterId, "chapter.reverted")).toEqual({
      git_ref: orphan.sha,
      target_sha: orphan.sha,
      from_git_ref: before.gitRef, // 章节从未发布 → null
      idempotency_key: opts.idempotencyKey,
      commit_message: "[author] revert: 自愈",
      content_hash: sha256Hex(targetContent),
      change_size: null
    });
    const ch = await mustReadChapter(ctx, chapterId);
    expect(ch.gitRef).toBe(orphan.sha); // 主行 git_ref 推进
    expect(ch.revision).toBe(before.revision + 1); // revertGitRef +1
    // 关键：自愈路径也**不动草稿**（revert 独有，publish 自愈会经 publishGitRef 清草稿）。
    expect(ch.draftContentTemp).toBe("未发布草稿");
    expect(ch.draftRevision).toBe(draftRevision);
  });
});

// #27 复核补测：decodeCursor→decodeAndParseCursor 的接线在 3 个 list repo 都改了，但原 diff 只测了 project；
// 这里补 chapter / chapter-version 两条列表接口的**畸形 / 跨列表 / 值级非法**游标错误路径，锁死它们各自的调用接线
// （防有人把某个 repo 回退成裸 parse，坏游标重新冒泡成 system.unknown/500 而全绿）。
describe("#27 复核补测：chapter / version 列表游标错误路径 → request.invalid_cursor(400)", () => {
  // 字符集合法但内容非 JSON → decodeCursor 内 JSON.parse 抛 SyntaxError → invalid_cursor。
  const malformed = Buffer.from("not-json{", "utf8").toString("base64url");
  const b64 = (v: unknown): string => Buffer.from(JSON.stringify(v), "utf8").toString("base64url");

  it("listChapters：畸形 / 跨列表 / 值级非法游标 → invalid_cursor", async () => {
    const ctx = await seedTenant();
    const projectId = await seedProject(ctx);
    await expect(
      service.listChapters(ctx, projectId, { limit: 10, cursor: malformed })
    ).rejects.toMatchObject({ code: "request.invalid_cursor", httpStatus: 400 });
    // 跨列表：project cursor 回传 chapters（sort/字段均不匹配）→ ZodError → invalid_cursor。
    await expect(
      service.listChapters(ctx, projectId, {
        limit: 10,
        cursor: b64({
          v: 1,
          sort: "updated_at_desc",
          updated_at: "2026-06-14T00:00:00.000Z",
          id: createUuidV7()
        })
      })
    ).rejects.toMatchObject({ code: "request.invalid_cursor" });
    await expect(
      service.listChapters(ctx, projectId, { limit: 10, cursor: b64({ n: 1 }) })
    ).rejects.toMatchObject({ code: "request.invalid_cursor", httpStatus: 400 });
    // 值级非法（#68）：固定 payload 内 chapter_number 小数 / 负数 / int4 越界须在 zod 边界翻 400。
    for (const n of [1.5, 1e20, -1, 2_147_483_648]) {
      await expect(
        service.listChapters(ctx, projectId, {
          limit: 10,
          cursor: b64({
            v: 1,
            sort: "chapter_number_asc",
            chapter_number: n,
            id: createUuidV7()
          })
        })
      ).rejects.toMatchObject({ code: "request.invalid_cursor", httpStatus: 400 });
    }
    // PG int4 正上界仍是合法游标值；值域不能因防越界而误收窄。
    await expect(
      service.listChapters(ctx, projectId, {
        limit: 10,
        cursor: b64({
          v: 1,
          sort: "chapter_number_asc",
          chapter_number: 2_147_483_647,
          id: createUuidV7()
        })
      })
    ).resolves.toEqual({ items: [], nextCursor: null });
  });

  it("listVersions：畸形 / 跨列表 / 值级非法游标 → invalid_cursor", async () => {
    const ctx = await seedTenant();
    const projectId = await seedProject(ctx);
    const created = await service.createChapter(
      ctx,
      mkReq(),
      mkCmd(projectId, 1, "第一章"),
      mkOpts("chapter.create")
    );
    if (created.replayed) throw new Error("应首次执行");
    const chapterId = created.result.id;

    await expect(
      service.listVersions(ctx, chapterId, { limit: 10, cursor: malformed })
    ).rejects.toMatchObject({ code: "request.invalid_cursor", httpStatus: 400 });
    // 跨列表：project cursor 回传 versions → ZodError → invalid_cursor。
    await expect(
      service.listVersions(ctx, chapterId, {
        limit: 10,
        cursor: b64({
          v: 1,
          sort: "updated_at_desc",
          updated_at: "2026-06-14T00:00:00.000Z",
          id: createUuidV7()
        })
      })
    ).rejects.toMatchObject({ code: "request.invalid_cursor" });
    await expect(
      service.listVersions(ctx, chapterId, {
        limit: 10,
        cursor: b64({ c: "2026-06-14T00:00:00.000Z", g: "deadbeef" })
      })
    ).rejects.toMatchObject({ code: "request.invalid_cursor", httpStatus: 400 });
    // 值级非法（#27 复核）：固定 payload 的 created_at 非 ISO → invalid_cursor(400)。
    await expect(
      service.listVersions(ctx, chapterId, {
        limit: 10,
        cursor: b64({ v: 1, sort: "created_at_desc", created_at: "not-a-date", sha: "deadbeef" })
      })
    ).rejects.toMatchObject({ code: "request.invalid_cursor", httpStatus: 400 });
    // z.iso.datetime() 接受 year 0000、z.string() 接受 NUL，但 PG timestamptz/text 参数分别会抛 22008/22021。
    for (const cursor of [
      b64({
        v: 1,
        sort: "created_at_desc",
        created_at: "0000-01-01T00:00:00.000Z",
        sha: "deadbeef"
      }),
      b64({
        v: 1,
        sort: "created_at_desc",
        created_at: "2026-06-14T00:00:00.000Z",
        sha: "contains\u0000nul"
      })
    ]) {
      await expect(service.listVersions(ctx, chapterId, { limit: 10, cursor })).rejects.toMatchObject({
        code: "request.invalid_cursor",
        httpStatus: 400
      });
    }
    // 普通任意 text 仍可安全进入 keyset；只拒绝 PG 本身无法表示的 NUL。
    await expect(
      service.listVersions(ctx, chapterId, {
        limit: 10,
        cursor: b64({
          v: 1,
          sort: "created_at_desc",
          created_at: "2026-06-14T00:00:00.000Z",
          sha: "not-a-sha-but-valid-text"
        })
      })
    ).resolves.toEqual({ items: [], nextCursor: null });
  });

  describe("L2 草稿写入（#19 / #204）", () => {
    // 建章节并推进到编辑入口状态（USER_REVIEW / APPROVED），返回 chapterId。BACKLOG→DRAFTING→REVIEWING→USER_REVIEW 主 revision 1→4。
    async function seedEditableChapter(
      ctx: TenantContext,
      projectId: ProjectId,
      chapterNumber: number,
      target: "USER_REVIEW" | "APPROVED"
    ): Promise<ChapterId> {
      const out = await service.createChapter(
        ctx,
        mkReq(),
        mkCmd(projectId, chapterNumber, `第${String(chapterNumber)}章`),
        mkOpts("chapter.create")
      );
      if (out.replayed) throw new Error("应首次执行");
      const chapterId = out.result.id;
      await transitionChapter(ctx, chapterId, "BACKLOG", "DRAFTING");
      await transitionChapter(ctx, chapterId, "DRAFTING", "REVIEWING");
      await transitionChapter(ctx, chapterId, "REVIEWING", "USER_REVIEW");
      if (target === "APPROVED") {
        await transitionChapter(ctx, chapterId, "USER_REVIEW", "APPROVED");
      }
      return chapterId;
    }

    it.each([
      ["旧请求", 4, null, "chapter.revision_conflict"],
      ["只换章节版本", 5, null, "chapter.draft_base_conflict"],
      ["只换引用", 5, "abcdef1", "chapter.git_ref_conflict"]
    ] as const)(
      "#329 只推进章节版本后拒绝%s且原稿不变",
      async (_, expectedRevision, expectedBaseGitRef, code) => {
        const ctx = await seedTenant();
        const chapterId = await seedEditableChapter(ctx, await seedProject(ctx), 1, "USER_REVIEW");
        await service.saveDraft(ctx, {
          chapterId,
          draftContentTemp: "原稿",
          expectedDraftRevision: 1,
          expectedRevision: 4,
          expectedBaseGitRef: null,
          draftSessionId: createUuidV7()
        });
        await transitionChapter(ctx, chapterId, "USER_REVIEW", "APPROVED");
        const before = await mustReadChapter(ctx, chapterId);
        expect(before).toMatchObject({ revision: 5, gitRef: null, draftRevision: 2 });
        const result = await service
          .saveDraft(ctx, {
            chapterId,
            expectedDraftRevision: 2,
            expectedRevision,
            expectedBaseGitRef,
            draftContentTemp: "覆盖",
            draftSessionId: createUuidV7()
          })
          .catch((error: unknown) => error);
        expect.soft(result).toMatchObject({ code, httpStatus: 409 });
        expect(await mustReadChapter(ctx, chapterId)).toEqual(before);
      }
    );

    it("幸福路径：写 draft_content_temp + 推进 draft_revision，不动主 revision 与状态", async () => {
      const ctx = await seedTenant();
      const projectId = await seedProject(ctx);
      const chapterId = await seedEditableChapter(ctx, projectId, 1, "USER_REVIEW");
      const before = await mustReadChapter(ctx, chapterId);
      expect(before.draftRevision).toBe(1);
      expect(before.draftContentTemp).toBeNull();

      const sessionId = createUuidV7();
      const result = await service.saveDraft(ctx, {
        chapterId,
        draftContentTemp: "作者编辑中的草稿正文",
        expectedRevision: 4,
        expectedBaseGitRef: null,
        expectedDraftRevision: 1,
        draftSessionId: sessionId
      });

      expect(result.chapterId).toBe(chapterId);
      expect(result.draftRevision).toBe(2); // 1→2
      expect(result.draftUpdatedAt).toBeInstanceOf(Date);

      const after = await mustReadChapter(ctx, chapterId);
      expect(after.draftContentTemp).toBe("作者编辑中的草稿正文");
      expect(after.draftRevision).toBe(2);
      expect(after.draftSessionId).toBe(sessionId);
      expect(after.revision).toBe(before.revision); // 主 revision 不动（独立 draft_revision 锁）
      expect(after.status).toBe("USER_REVIEW"); // 草稿保存不改状态
    });

    it("APPROVED 状态同样允许保存草稿", async () => {
      const ctx = await seedTenant();
      const projectId = await seedProject(ctx);
      const chapterId = await seedEditableChapter(ctx, projectId, 1, "APPROVED");

      const result = await service.saveDraft(ctx, {
        chapterId,
        draftContentTemp: "APPROVED 后继续微调",
        expectedRevision: 5,
        expectedBaseGitRef: null,
        expectedDraftRevision: 1,
        draftSessionId: createUuidV7()
      });
      expect(result.draftRevision).toBe(2);
      expect((await mustReadChapter(ctx, chapterId)).status).toBe("APPROVED");
    });

    it.each(["save", "discard"] as const)(
      "#204 %s 并发迁入 DRAFTING.streaming 后必须按锁内新状态拒绝",
      async (operation) => {
        const ctx = await seedTenant();
        const projectId = await seedProject(ctx);
        const chapterId = await seedEditableChapter(ctx, projectId, 1, "USER_REVIEW");
        if (operation === "discard") {
          await service.saveDraft(ctx, {
            chapterId,
            draftContentTemp: "不得清理",
            draftSessionId: createUuidV7(),
            expectedRevision: 4,
            expectedBaseGitRef: null,
            expectedDraftRevision: 1
          });
        }
        const firstReadCompleted = createDeferredSignal();
        const releaseFirstRead = createDeferredSignal();
        // 让另一事务在首次可见性读和持锁读取之间提交状态迁移。
        const gatedTransaction: WithTenantTransaction = (tenantCtx, fn, options) =>
          withTenantTransaction(
            tenantCtx,
            async (db) => {
              const read = db.chapters.findChapterById.bind(db.chapters);
              const spy = vi.spyOn(db.chapters, "findChapterById").mockImplementationOnce(async (id) => {
                const found = await read(id);
                firstReadCompleted.resolve();
                await releaseFirstRead.promise;
                return found;
              });
              try {
                return await fn(db);
              } finally {
                spy.mockRestore();
              }
            },
            options
          );
        const gatedService = createTestChapterService(
          fakeGit.port,
          testConflictCurrent,
          createIdempotentUnitOfWork({ withTenantTransaction: gatedTransaction }).withIdempotentUnitOfWork,
          gatedTransaction
        );
        const command =
          operation === "save"
            ? gatedService.saveDraft(ctx, {
                chapterId,
                draftContentTemp: "不应落库的并发草稿",
                expectedRevision: 4,
                expectedBaseGitRef: null,
                expectedDraftRevision: 1,
                draftSessionId: createUuidV7()
              })
            : gatedService.discardDraft(
                ctx,
                mkReq(),
                { chapterId, expectedDraftRevision: 2 },
                mkOpts("chapter.draft.discard")
              );
        const outcome = command.then(
          () => ({ kind: "resolved" as const }),
          (error: unknown) => ({ kind: "rejected" as const, error })
        );
        try {
          await Promise.race([
            firstReadCompleted.promise,
            outcome.then(() => {
              throw new Error("草稿命令绕过可见性读取");
            })
          ]);
          await client.system`UPDATE chapters SET status='DRAFTING',draft_substate='streaming',revision=revision+1 WHERE id=${chapterId}`;
        } finally {
          releaseFirstRead.resolve();
          await outcome;
        }
        expect(await outcome).toMatchObject({
          kind: "rejected",
          error: {
            code: "chapter.edit_not_allowed",
            httpStatus: 422,
            params: { chapter_id: chapterId, status: "DRAFTING" }
          }
        });
        expect(await mustReadChapter(ctx, chapterId)).toMatchObject({
          status: "DRAFTING",
          draftContentTemp: operation === "save" ? null : "不得清理",
          draftRevision: operation === "save" ? 1 : 2
        });
        expect(await chapterEventKinds(ctx, chapterId)).not.toContain("chapter.draft_discarded");
      }
    );

    it.each(["save", "discard"] as const)(
      "%s 等锁期间项目软删且章节刚变为可编辑，不能拼接两个时点的权限",
      async (operation) => {
        const ctx = await seedTenant();
        const projectId = await seedProject(ctx);
        const { chapterId, draftRevision } = await seedChapterWithDraft(ctx, projectId, 1, "保留草稿");
        await transitionChapter(ctx, chapterId, "BACKLOG", "DRAFTING");
        await transitionChapter(ctx, chapterId, "DRAFTING", "REVIEWING");
        const before = await mustReadChapter(ctx, chapterId);
        let outcome: Promise<unknown> | undefined;
        try {
          await client.system.begin(async (tx) => {
            // 原子切换可见状态。旧实现会先读到尚未软删的项目，再等到新的 USER_REVIEW 行。
            await tx`UPDATE projects SET deleted_at=now() WHERE id=${projectId}`;
            await tx`UPDATE chapters SET status='USER_REVIEW', revision=revision+1 WHERE id=${chapterId}`;
            const command =
              operation === "save"
                ? service.saveDraft(ctx, {
                    chapterId,
                    draftContentTemp: "不能覆盖",
                    draftSessionId: createUuidV7(),
                    expectedRevision: 1,
                    expectedBaseGitRef: null,
                    expectedDraftRevision: draftRevision
                  })
                : service.discardDraft(
                    ctx,
                    mkReq(),
                    { chapterId, expectedDraftRevision: draftRevision },
                    mkOpts("chapter.draft.discard")
                  );
            outcome = command.catch((error: unknown) => error);
            await vi.waitUntil(
              async () => {
                const [row] = await tx`
                  SELECT 1 FROM pg_locks WHERE NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid))
                `;
                return row !== undefined;
              },
              { interval: 10, timeout: 5_000 }
            );
          });
        } finally {
          await outcome;
        }
        expect(await mustReadChapter(ctx, chapterId)).toMatchObject({
          status: "USER_REVIEW",
          draftRevision,
          draftContentTemp: before.draftContentTemp,
          draftSessionId: before.draftSessionId,
          draftUpdatedAt: before.draftUpdatedAt
        });
        expect(await chapterEventKinds(ctx, chapterId)).not.toContain("chapter.draft_discarded");
        expect(await outcome).toMatchObject({
          code: "chapter.not_found",
          httpStatus: 404,
          params: { chapter_id: chapterId }
        });
      }
    );

    it("#204 仓储 CAS 单独拒绝旧版本，服务拒绝非丢弃 scope", async () => {
      const ctx = await seedTenant();
      const projectId = await seedProject(ctx);
      const chapterId = await seedEditableChapter(ctx, projectId, 1, "APPROVED");
      await service.saveDraft(ctx, {
        chapterId,
        draftContentTemp: "真实内容",
        draftSessionId: createUuidV7(),
        expectedRevision: 5,
        expectedBaseGitRef: null,
        expectedDraftRevision: 1
      });
      const before = await mustReadChapter(ctx, chapterId);
      expect(
        await withTenantTransaction(ctx, (db) =>
          db.chapters.discardDraftIfCurrent({
            chapterId,
            expectedDraftRevision: 1
          })
        )
      ).toBeNull();
      await expect(async () =>
        service.discardDraft(ctx, mkReq(), { chapterId, expectedDraftRevision: 2 }, mkOpts("chapter.publish"))
      ).rejects.toMatchObject({
        code: "request.invalid_idempotency_key"
      });
      expect(await mustReadChapter(ctx, chapterId)).toEqual(before);
    });

    it.each(["CAS", "event", "snapshot"] as const)(
      "#204 %s 故障完整回滚 L2、事件和成功快照",
      async (fault) => {
        const ctx = await seedTenant();
        const projectId = await seedProject(ctx);
        const chapterId = await seedEditableChapter(ctx, projectId, 1, "USER_REVIEW");
        await service.saveDraft(ctx, {
          chapterId,
          draftContentTemp: "不能丢失",
          expectedRevision: 4,
          expectedBaseGitRef: null,
          expectedDraftRevision: 1,
          draftSessionId: createUuidV7()
        });
        const before = await mustReadChapter(ctx, chapterId);
        const events = await chapterEventKinds(ctx, chapterId);
        const command = { chapterId, expectedDraftRevision: 2 };
        const opts = mkOpts("chapter.draft.discard");
        let reached = 0;
        const injected: WithTenantTransaction = (tenantCtx, fn, options) =>
          withTenantTransaction(
            tenantCtx,
            async (db) => {
              const append = db.eventStore.append.bind(db.eventStore);
              const mark = db.idempotency.markSucceeded.bind(db.idempotency);
              // 在真实 SQL 已执行、事务尚未提交的边界注入故障。CAS 模拟锁值仍命中却返回零行。
              const spy =
                fault === "CAS"
                  ? vi.spyOn(db.chapters, "discardDraftIfCurrent").mockImplementationOnce(() => {
                      reached++;
                      return Promise.resolve(null);
                    })
                  : fault === "event"
                    ? vi.spyOn(db.eventStore, "append").mockImplementationOnce(async (event) => {
                        await append(event);
                        reached++;
                        throw new Error("event fault");
                      })
                    : vi.spyOn(db.idempotency, "markSucceeded").mockImplementationOnce(async (input) => {
                        await mark(input);
                        reached++;
                        throw new Error("snapshot fault");
                      });
              try {
                return await fn(db);
              } finally {
                spy.mockRestore();
              }
            },
            options
          );
        const failing = createTestChapterService(
          fakeGit.port,
          testConflictCurrent,
          createIdempotentUnitOfWork({ withTenantTransaction: injected }).withIdempotentUnitOfWork,
          injected
        );
        const result = failing.discardDraft(ctx, mkReq(), command, opts);
        if (fault === "CAS")
          await expect(result).rejects.toMatchObject({ code: "system.unknown", httpStatus: 500 });
        else await expect(result).rejects.toThrow(fault + " fault");
        expect(reached).toBe(1);
        expect(await mustReadChapter(ctx, chapterId)).toEqual(before);
        expect(await chapterEventKinds(ctx, chapterId)).toEqual(events);
        const records = await client.system`SELECT status, response_status, error_code FROM idempotency_keys
          WHERE tenant_id=${ctx.tenantId} AND idempotency_key=${opts.idempotencyKey}`;
        expect(records).toEqual([
          {
            status: fault === "CAS" ? "failed_final" : "failed_retryable",
            response_status: 500,
            error_code: "system.unknown"
          }
        ]);
        if (fault !== "CAS") {
          await expect(service.discardDraft(ctx, mkReq(), command, opts)).resolves.toMatchObject({
            replayed: false,
            result: { chapterId, discarded: true, draftRevision: 3 }
          });
          expect(
            (await chapterEventKinds(ctx, chapterId)).filter((kind) => kind === "chapter.draft_discarded")
          ).toHaveLength(1);
        }
      }
    );

    it("状态门禁：DRAFTING 缺少暂停证据拒绝保存，草稿不落库", async () => {
      const ctx = await seedTenant();
      const projectId = await seedProject(ctx);
      const out = await service.createChapter(
        ctx,
        mkReq(),
        mkCmd(projectId, 1, "第一章"),
        mkOpts("chapter.create")
      );
      if (out.replayed) throw new Error("应首次执行");
      const chapterId = out.result.id;
      await transitionChapter(ctx, chapterId, "BACKLOG", "DRAFTING");
      await expect(
        service.saveDraft(ctx, {
          chapterId,
          draftContentTemp: "不该被保存",
          expectedRevision: 1,
          expectedBaseGitRef: null,
          expectedDraftRevision: 1,
          draftSessionId: createUuidV7()
        })
      ).rejects.toMatchObject({ code: "chapter.edit_not_allowed", httpStatus: 422 });

      const after = await mustReadChapter(ctx, chapterId);
      expect(after.draftContentTemp).toBeNull(); // 门禁在写库前拒，草稿零副作用
      expect(after.draftRevision).toBe(1);
    });

    it("草稿锁失配：陈旧 expectedDraftRevision → chapter.draft_revision_conflict(409) 带 current，不覆盖已存草稿", async () => {
      const ctx = await seedTenant();
      const projectId = await seedProject(ctx);
      const chapterId = await seedEditableChapter(ctx, projectId, 1, "USER_REVIEW");
      const revisionBefore = (await mustReadChapter(ctx, chapterId)).revision;

      const firstSession = createUuidV7();
      // 首次保存成功：draft_revision 1→2。
      await service.saveDraft(ctx, {
        chapterId,
        draftContentTemp: "第一次保存",
        expectedRevision: 4,
        expectedBaseGitRef: null,
        expectedDraftRevision: 1,
        draftSessionId: firstSession
      });

      // 另一 tab 持陈旧 expectedDraftRevision=1 再保存 → 冲突（多 tab / 多设备）。
      await expect(
        service.saveDraft(ctx, {
          chapterId,
          draftContentTemp: "第二次（陈旧锁，应被拒）",
          expectedRevision: 4,
          expectedBaseGitRef: null,
          expectedDraftRevision: 1,
          draftSessionId: createUuidV7()
        })
      ).rejects.toMatchObject({
        name: "ConflictDomainError",
        code: "chapter.draft_revision_conflict",
        httpStatus: 409,
        params: { chapter_id: chapterId, expected_revision: 1, actual_revision: 2 },
        current: {
          kind: "chapter.draft_revision_conflict",
          chapter_id: chapterId,
          revision: revisionBefore, // 主 revision 未被草稿保存改动
          draft_revision: 2,
          git_ref: null
        }
      });

      // 冲突不覆盖已保存的第一次草稿（不是 lost update）。
      const after = await mustReadChapter(ctx, chapterId);
      expect(after.draftContentTemp).toBe("第一次保存");
      expect(after.draftRevision).toBe(2);
      expect(after.draftSessionId).toBe(firstSession);
    });

    it("L2 草稿不触发内容安全扫描：含黑名单词的草稿也能保存（违禁内容留给 L3 兜底）", async () => {
      const ctx = await seedTenant();
      const projectId = await seedProject(ctx);
      const chapterId = await seedEditableChapter(ctx, projectId, 1, "USER_REVIEW");
      // 词表含会命中草稿正文的黑名单词：若 saveDraft 误扫将被 422 拦截。
      const safetyService = createContentSafetyService([
        { term: "违禁草稿词", severity: "critical", category: "test_critical" }
      ]);
      const draftScanService = createTestChapterService(
        fakeGit.port,
        testConflictCurrent,
        withIdempotentUnitOfWork,
        withTenantTransaction,
        fakeGit.port,
        safetyService
      );

      const result = await draftScanService.saveDraft(ctx, {
        chapterId,
        draftContentTemp: "这段正文含违禁草稿词但仍应保存",
        expectedRevision: 4,
        expectedBaseGitRef: null,
        expectedDraftRevision: 1,
        draftSessionId: createUuidV7()
      });
      expect(result.draftRevision).toBe(2);
      expect((await mustReadChapter(ctx, chapterId)).draftContentTemp).toBe("这段正文含违禁草稿词但仍应保存");
    });

    it("不存在 / 跨租户章节 → chapter.not_found(404)", async () => {
      const ctxA = await seedTenant();
      const projectId = await seedProject(ctxA);
      const chapterId = await seedEditableChapter(ctxA, projectId, 1, "USER_REVIEW");

      // 不存在
      await expect(
        service.saveDraft(ctxA, {
          chapterId: createUuidV7(),
          draftContentTemp: "x",
          expectedRevision: 1,
          expectedBaseGitRef: null,
          expectedDraftRevision: 1,
          draftSessionId: createUuidV7()
        })
      ).rejects.toMatchObject({ code: "chapter.not_found", httpStatus: 404 });

      // 跨租户：B 看不到 A 的章节（RLS）
      const ctxB = await seedTenant();
      await expect(
        service.saveDraft(ctxB, {
          chapterId,
          draftContentTemp: "x",
          expectedRevision: 4,
          expectedBaseGitRef: null,
          expectedDraftRevision: 1,
          draftSessionId: createUuidV7()
        })
      ).rejects.toMatchObject({ code: "chapter.not_found", httpStatus: 404 });
    });
  });
});

describe("历史审核依据缺失的章节详情", () => {
  function chapterHttp(ctx: TenantContext, chapterService: ChapterService = service): Hono<AppEnv> {
    const app = new Hono<AppEnv>();
    app.use("*", requestContext);
    app.use("*", async (c, next) => {
      c.set("tenantContext", ctx);
      await next();
    });
    // 此 GET 只使用真实 ChapterService，其他路由依赖不会被调用。
    const unused = {} as never;
    app.route(
      "/api/v1/chapters",
      createChapterRoutes({
        materialService: unused,
        chapterService,
        projectService: unused,
        ruleService: unused,
        outlineService: unused,
        writerGenerationService: unused,
        reviewerService: unused
      })
    );
    app.onError(onError);
    return app;
  }

  async function seedLegacyMarker(gitRef: string | null) {
    const ctx = await seedTenant();
    const projectId = await seedProject(ctx);
    const { chapterId } = await seedChapterWithDraft(ctx, projectId, 1, "保留的旧草稿");
    await client.system`UPDATE chapters SET status='REVIEWING', revision=7, git_ref=${gitRef} WHERE id=${chapterId}`;
    const url = process.env["DATABASE_URL"];
    if (!url) throw new Error("测试需要隔离数据库的管理连接");
    const admin = postgres(url, { max: 1 });
    try {
      await admin`INSERT INTO legacy_review_unresolved
        (chapter_id, tenant_id, project_id, chapter_revision, git_ref)
        VALUES (${chapterId}, ${ctx.tenantId}, ${projectId}, 7, ${gitRef})`;
    } finally {
      await admin.end();
    }
    return { ctx, projectId, chapterId, gitRef };
  }

  async function appendHistoricalRequest(
    fixture: Awaited<ReturnType<typeof seedLegacyMarker>>,
    requestStream?: string
  ) {
    const { ctx, projectId, chapterId } = fixture;
    const stream = `CHAPTER:${chapterId.toUpperCase()}`;
    const causeId = createUuidV7();
    const requestId = createUuidV7();
    const entity = JSON.stringify({ kind: "chapter", id: chapterId });
    const cause = JSON.stringify({
      chapter_id: chapterId,
      git_ref: "abcdef123",
      source: "author_publish",
      idempotency_key: `chapter.publish:${createUuidV7()}`
    });
    const request = JSON.stringify({
      chapter_id: chapterId,
      chapter_revision: 7,
      git_ref: "abcdef123",
      round: "textual",
      source: "author_publish",
      requested_by_user_id: ctx.userId,
      review_basis: {
        v: 1,
        rule_id: createUuidV7(),
        rule_revision: 1,
        detailed_outline: "冻结细纲",
        writing_constraints: {},
        hook_design: {},
        author_intent_ids: []
      }
    });
    await client.system`INSERT INTO event_store
      (event_id, tenant_id, project_id, stream_id, stream_revision, kind, kind_version,
        actor_type, actor_id, entity_ref, payload, cause_event_id, git_ref)
      VALUES
        (${causeId}, ${ctx.tenantId}, ${projectId}, ${stream}, 1000, 'chapter.review_resubmitted', 1,
          'user', ${ctx.userId}, ${entity}::text::jsonb, ${cause}::text::jsonb, NULL, 'abcdef123'),
        (${requestId}, ${ctx.tenantId}, ${projectId}, ${requestStream ?? stream}, 1001, 'review.auto_requested', 1,
          'system', NULL, ${entity}::text::jsonb, ${request}::text::jsonb, ${causeId}, 'abcdef123')`;
    return requestId;
  }

  it.each([null, "abcdef123"])("精确标记可只读投影，Git ref=%s", async (gitRef) => {
    const { ctx, projectId, chapterId } = await seedLegacyMarker(gitRef);
    const [before] = await client.system<{ events: string; operations: string; workset: string }[]>`
      SELECT (SELECT count(*)::text FROM event_store WHERE project_id=${projectId}) AS events,
        (SELECT count(*)::text FROM idempotency_keys WHERE tenant_id=${ctx.tenantId}) AS operations,
        (SELECT count(*)::text FROM auto_review_scan_workset WHERE tenant_id=${ctx.tenantId}) AS workset`;
    const detail = await service.getChapterDetail(ctx, chapterId);
    expect(detail.autoReview).toEqual({ status: "legacy_unresolved" });
    expect(chapterDetailToResource(detail).auto_review).toEqual({ status: "legacy_unresolved" });
    const response = await chapterHttp(ctx).request(`/api/v1/chapters/${chapterId}`);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ data: { auto_review: { status: "legacy_unresolved" } } });
    const [after] = await client.system<{ events: string; operations: string; workset: string }[]>`
      SELECT (SELECT count(*)::text FROM event_store WHERE project_id=${projectId}) AS events,
        (SELECT count(*)::text FROM idempotency_keys WHERE tenant_id=${ctx.tenantId}) AS operations,
        (SELECT count(*)::text FROM auto_review_scan_workset WHERE tenant_id=${ctx.tenantId}) AS workset`;
    expect(after).toEqual(before);
    const other = await seedTenant();
    await expect(service.getChapterDetail(other, chapterId)).rejects.toMatchObject({
      code: "chapter.not_found"
    });
    expect((await chapterHttp(other).request(`/api/v1/chapters/${chapterId}`)).status).toBe(404);
    const input = { tenantId: ctx.tenantId, projectId, chapterId, chapterRevision: 7, gitRef };
    expect(await withTenantTransaction(ctx, (db) => db.autoReviewProjection.isLegacyUnresolved(input))).toBe(
      true
    );
    expect(
      await withTenantTransaction(other, (db) => db.autoReviewProjection.isLegacyUnresolved(input))
    ).toBe(false);
    expect(
      await withTenantTransaction(ctx, (db) =>
        db.autoReviewProjection.isLegacyUnresolved({ ...input, chapterRevision: 8 })
      )
    ).toBe(false);
    expect(
      await withTenantTransaction(ctx, (db) =>
        db.autoReviewProjection.isLegacyUnresolved({ ...input, gitRef: gitRef === null ? "abcdef123" : null })
      )
    ).toBe(false);
  });

  it("无标记、新请求损坏或章节基线变化时仍 fail closed", async () => {
    const unmarked = await seedTenant();
    const projectId = await seedProject(unmarked);
    const { chapterId } = await seedChapterWithDraft(unmarked, projectId, 1, "旧草稿");
    await client.system`UPDATE chapters SET status='REVIEWING' WHERE id=${chapterId}`;
    await expect(service.getChapterDetail(unmarked, chapterId)).rejects.toMatchObject({
      code: "system.unknown"
    });

    const changed = await seedLegacyMarker(null);
    await client.system`UPDATE chapters SET git_ref='abcdef123' WHERE id=${changed.chapterId}`;
    await expect(service.getChapterDetail(changed.ctx, changed.chapterId)).rejects.toMatchObject({
      code: "system.unknown"
    });

    const invalid = await seedLegacyMarker(null);
    const stream = `chapter:${invalid.chapterId}`;
    await client.system`INSERT INTO event_store
      (event_id, tenant_id, project_id, stream_id, stream_revision, kind, payload)
      SELECT ${createUuidV7()}, ${invalid.ctx.tenantId}, ${invalid.projectId}, ${stream},
        COALESCE(MAX(stream_revision), 0) + 1, 'review.auto_requested', '{}'::jsonb
      FROM event_store WHERE tenant_id=${invalid.ctx.tenantId} AND project_id=${invalid.projectId}
        AND stream_id=${stream}`;
    await expect(service.getChapterDetail(invalid.ctx, invalid.chapterId)).rejects.toMatchObject({
      code: "system.unknown"
    });
    const response = await chapterHttp(invalid.ctx).request(`/api/v1/chapters/${invalid.chapterId}`);
    expect(response.status).toBe(500);
    expect(await response.json()).toMatchObject({ error_code: "system.unknown" });
    expect(
      await withTenantTransaction(invalid.ctx, (db) =>
        db.autoReviewProjection.isLegacyUnresolved({
          tenantId: invalid.ctx.tenantId,
          projectId: invalid.projectId,
          chapterId: invalid.chapterId,
          chapterRevision: 7,
          gitRef: null
        })
      )
    ).toBe(false);
  });

  it("已有有效请求时优先投影请求，不让同版本历史标记覆盖排队状态", async () => {
    const fixture = await seedReviewVersionWrite("publish", true);
    const result = await fixture.execute(service);
    if (result.replayed) throw new Error("应首次提交审核");
    const chapter = result.result.chapter;
    const url = process.env["DATABASE_URL"];
    if (!url) throw new Error("测试需要隔离数据库的管理连接");
    const admin = postgres(url, { max: 1 });
    try {
      // 模拟历史标记与后续请求并存；迁移本身不会为有请求的章节创建标记。
      await admin`INSERT INTO legacy_review_unresolved
        (chapter_id, tenant_id, project_id, chapter_revision, git_ref)
        VALUES (${fixture.chapterId}, ${fixture.ctx.tenantId}, ${fixture.projectId}, ${chapter.revision}, ${chapter.gitRef})`;
    } finally {
      await admin.end();
    }
    const detail = await service.getChapterDetail(fixture.ctx, fixture.chapterId);
    expect(detail.autoReview).toMatchObject({ status: "queued", source: "author_publish" });
    expect(
      await withTenantTransaction(fixture.ctx, (db) =>
        db.autoReviewProjection.isLegacyUnresolved({
          tenantId: fixture.ctx.tenantId,
          projectId: fixture.projectId,
          chapterId: fixture.chapterId,
          chapterRevision: chapter.revision,
          gitRef: chapter.gitRef
        })
      )
    ).toBe(false);
  });

  it("大写章节流的有效请求优先于历史标记并返回 queued", async () => {
    const fixture = await seedLegacyMarker("abcdef123");
    const requestId = await appendHistoricalRequest(fixture);
    const response = await chapterHttp(fixture.ctx).request(`/api/v1/chapters/${fixture.chapterId}`);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      data: { auto_review: { request_id: requestId, status: "queued", source: "author_publish" } }
    });
    expect(
      await withTenantTransaction(fixture.ctx, (db) =>
        db.autoReviewProjection.isLegacyUnresolved({
          tenantId: fixture.ctx.tenantId,
          projectId: fixture.projectId,
          chapterId: fixture.chapterId,
          chapterRevision: 7,
          gitRef: "abcdef123"
        })
      )
    ).toBe(false);
  });

  it("流名损坏的请求在扫描、标记复查和章节 HTTP 详情中都不能算缺失", async () => {
    const fixture = await seedLegacyMarker("abcdef123");
    // 与上一个 queued 反例用同一完整请求，仅改变请求的物理流。
    const requestId = await appendHistoricalRequest(fixture, "incorrect-stream");
    const { ctx, projectId, chapterId } = fixture;
    expect(
      await withSystemTransaction((db) => db.autoReviewScan.findUnsettledAutoReviewRequest(requestId))
    ).toMatchObject({ kind: "invalid", item: { reason: "invalid_request" } });
    expect
      .soft(
        await withTenantTransaction(ctx, (db) =>
          db.autoReviewProjection.isLegacyUnresolved({
            tenantId: ctx.tenantId,
            projectId,
            chapterId,
            chapterRevision: 7,
            gitRef: fixture.gitRef
          })
        )
      )
      .toBe(false);
    const response = await chapterHttp(ctx).request(`/api/v1/chapters/${chapterId}`);
    expect.soft(response.status).toBe(500);
    expect(await response.json()).toMatchObject({ error_code: "system.unknown" });
  });

  it("大写章节流的损坏请求不能被历史标记掩盖", async () => {
    const fixture = await seedLegacyMarker(null);
    await client.system`INSERT INTO event_store
      (event_id, tenant_id, project_id, stream_id, stream_revision, kind, payload)
      VALUES (${createUuidV7()}, ${fixture.ctx.tenantId}, ${fixture.projectId},
        ${`CHAPTER:${fixture.chapterId.toUpperCase()}`}, 1, 'review.auto_requested', '{}'::jsonb)`;
    const response = await chapterHttp(fixture.ctx).request(`/api/v1/chapters/${fixture.chapterId}`);
    expect(response.status).toBe(500);
    expect(await response.json()).toMatchObject({ error_code: "system.unknown" });
  });

  it("同一章节存在不同物理流时不按跨流 revision 随意选择请求", async () => {
    const fixture = await seedLegacyMarker("abcdef123");
    await appendHistoricalRequest(fixture);
    await client.system`INSERT INTO event_store
      (event_id, tenant_id, project_id, stream_id, stream_revision, kind, payload)
      SELECT ${createUuidV7()}, ${fixture.ctx.tenantId}, ${fixture.projectId},
        ${`chapter:${fixture.chapterId}`}, COALESCE(MAX(stream_revision), 0) + 1, 'review.auto_requested', '{}'::jsonb
      FROM event_store WHERE tenant_id=${fixture.ctx.tenantId} AND project_id=${fixture.projectId}
        AND stream_id=${`chapter:${fixture.chapterId}`}`;
    const response = await chapterHttp(fixture.ctx).request(`/api/v1/chapters/${fixture.chapterId}`);
    expect(response.status).toBe(500);
    expect(await response.json()).toMatchObject({ error_code: "system.unknown" });
  });

  it.each([
    [999, 200],
    [1002, 500]
  ])("同一物理流的损坏请求 revision=%i 时按最新请求投影", async (revision, status) => {
    const fixture = await seedLegacyMarker("abcdef123");
    const requestId = await appendHistoricalRequest(fixture);
    await client.system`INSERT INTO event_store
      (event_id, tenant_id, project_id, stream_id, stream_revision, kind, payload)
      VALUES (${createUuidV7()}, ${fixture.ctx.tenantId}, ${fixture.projectId},
        ${`CHAPTER:${fixture.chapterId.toUpperCase()}`}, ${revision}, 'review.auto_requested', '{}'::jsonb)`;
    const response = await chapterHttp(fixture.ctx).request(`/api/v1/chapters/${fixture.chapterId}`);
    expect(response.status).toBe(status);
    if (status === 200) {
      expect(await response.json()).toMatchObject({
        data: { auto_review: { request_id: requestId, status: "queued" } }
      });
    } else {
      expect(await response.json()).toMatchObject({ error_code: "system.unknown" });
    }
  });

  it.each([
    ["历史标记", false, false],
    ["历史标记含正文", false, true],
    ["有效请求", true, false],
    ["有效请求含正文", true, true]
  ])("%s 投影期间项目软删除返回章节 404", async (_description, hasRequest, includeContent) => {
    const fixture = await seedLegacyMarker("abcdef123");
    if (hasRequest) await appendHistoricalRequest(fixture);
    let reachedProjection = false;
    const gatedTransaction: WithTenantTransaction = (tenantCtx, fn, options) =>
      withTenantTransaction(
        tenantCtx,
        (db) =>
          fn({
            ...db,
            autoReviewProjection: {
              findLatestRequest: async (chapter) => {
                const event = await db.autoReviewProjection.findLatestRequest(chapter);
                await client.system`UPDATE projects SET deleted_at=now() WHERE id=${fixture.projectId}`;
                reachedProjection = true;
                return event;
              },
              isLegacyUnresolved: db.autoReviewProjection.isLegacyUnresolved.bind(db.autoReviewProjection),
              findOperation: db.autoReviewProjection.findOperation.bind(db.autoReviewProjection)
            }
          }),
        options
      );
    const gatedService = createTestChapterService(
      fakeGit.port,
      testConflictCurrent,
      withIdempotentUnitOfWork,
      gatedTransaction
    );
    const query = includeContent ? "?include_content=true" : "";
    const response = await chapterHttp(fixture.ctx, gatedService).request(
      `/api/v1/chapters/${fixture.chapterId}${query}`
    );
    expect(reachedProjection).toBe(true);
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ error_code: "chapter.not_found" });
  });
});
