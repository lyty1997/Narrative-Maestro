/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：使用真实 PostgreSQL 验证章节发布跨 PostgreSQL 与 Gitea 链路的事务、权限与回归边界。
 */

/**
 * A.11-P6（#25）真 Gitea + 真 PG 端到端矩阵：用**真 GiteaClient**（HTTP 调真 Gitea 实例）替代前几片的内存 fake，
 * 验证 fake 所假设的 Gitea 行为与真实例一致——content_hash 复用、last_commit_sha 语义、404 首发、commit message 回读、
 * SHA 形态（真 Gitea SHA-1=40 hex）。前置：docker PG + db:migrate + db:roles + `pnpm gitea:init`（admin/org/token 写 .env）。
 *
 * 门控：无 GITEA_ADMIN_TOKEN（CI 无 .env，.env.example token 为空）→ 整组 skip，使 `pnpm test:db` 在无 Gitea 环境仍绿；
 * 有 token 但实例不可达 → beforeAll 抛错（配置了就该可达，诚实暴露而非静默跳过）。
 *
 * 覆盖（#25 + chapter-publish-spec §8）：① 幸福路径全链路 create项目(建仓)→章节→草稿→publish→versions→getVersion→diff→revert
 *   ② 幂等重放 publish 不重复 commit/版本行 ③ 无变化发布 reused 不新 commit + 清草稿 ④ 崩溃自愈复用真 SHA 补登
 *   ⑤ 冲突 commit 前拒无孤儿 + 跨租户 404 ⑥ #73 建仓成功后 tx2 失败 / 建仓后响应丢失均复用同一真仓
 *   ⑦ #87 最大 50 条版本页夹孤儿 commit 时，Gitea 历史跨页补全 message。
 * 每个用例造全新 tenant/project（真仓 nm-platform/{projectId}），afterAll best-effort 删仓清理（dev Gitea 卫生）。
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { planSummary, entryToResource } from "../../apps/api/src/lib/wire/material-mapper.ts";
import { ruleRecordToResource } from "../../apps/api/src/lib/wire/rule-mapper.ts";
import {
  toChapterConflictCurrent,
  draftDiscardToResponse
} from "../../apps/api/src/lib/wire/chapter-mapper.ts";
import { outlineRecordToResource } from "../../apps/api/src/lib/wire/outline-mapper.ts";
import { defineCurrentApprovalHistory } from "../helpers/current-approval-history.ts";
import { defineDraftCleanupRaces } from "../helpers/chapter-draft-race.ts";

import {
  buildSystemDb,
  buildTenantDb,
  createChapterService,
  createContentSafetyService,
  createDbClient,
  createGiteaClient,
  createIdempotentUnitOfWork,
  createPgTransactions,
  createMaterialService,
  createProjectService,
  createRuleService,
  loadDbPoolConfigFromEnv,
  loadGiteaConfigFromEnv,
  sha256Hex
} from "@narrative-maestro/core";
import type {
  ChapterId,
  ChapterService,
  CommandContext,
  CreateProjectCommand,
  DbClient,
  GitContentStore,
  GitHistoryReader,
  GitRepoProvisioner,
  ProjectId,
  ProjectService,
  RequestContext,
  TenantContext,
  WithSystemTransaction,
  WithTenantTransaction
} from "@narrative-maestro/core";
import type { OperationType } from "@narrative-maestro/shared";
import { createUuidV7 } from "@narrative-maestro/shared";

// 门控：token 缺省（CI / 未 gitea:init）→ 整组 skip。读 process.env 仅为决定 skip；真正的配置校验走 loadGiteaConfigFromEnv。
const giteaToken = process.env["GITEA_ADMIN_TOKEN"] ?? "";
const giteaBaseUrl = (process.env["GITEA_BASE_URL"] ?? "").replace(/\/+$/, "");
const giteaConfigured = giteaToken.length > 0 && giteaBaseUrl.length > 0;

let client: DbClient;
let withTenantTransaction: WithTenantTransaction;
let withSystemTransaction: WithSystemTransaction;
let projectService: ProjectService;
let chapterService: ChapterService;
// 真 GiteaClient（一实例实现三端口交集），同时供崩溃自愈用例直接造孤儿 commit。
let gitea: GitRepoProvisioner & GitContentStore & GitHistoryReader;
const createdRepos: string[] = []; // 跟踪建过的真仓名（=projectId），afterAll 清理。

// 删仓（best-effort，afterAll 清理 dev Gitea 卫生）：DELETE /repos/{org}/{repo}，失败吞掉不影响测试结论。
async function deleteRepoBestEffort(org: string, repo: string): Promise<void> {
  try {
    await fetch(`${giteaBaseUrl}/api/v1/repos/${encodeURIComponent(org)}/${encodeURIComponent(repo)}`, {
      method: "DELETE",
      headers: { authorization: `token ${giteaToken}` },
      signal: AbortSignal.timeout(5000)
    });
  } catch {
    // 清理失败无害（仓残留在 dev Gitea，UUID 唯一不会撞下次运行）。
  }
}

describe.skipIf(!giteaConfigured)("A.11-P6 真 Gitea + 真 PG e2e", () => {
  let giteaOrg = "";
  let ready = false; // beforeAll 成功装配后置 true；afterAll 据此决定是否关连接（探测失败时 client 未建）。

  beforeAll(async () => {
    // ① 可达性探测：配置了 token 却连不上 → 抛错（诚实暴露 misconfig，而非静默跳过让矩阵假绿）。
    const probe = await fetch(`${giteaBaseUrl}/api/v1/version`, {
      headers: { authorization: `token ${giteaToken}` },
      signal: AbortSignal.timeout(3000)
    }).catch((err: unknown) => {
      throw new Error(
        `Gitea 已配置（GITEA_ADMIN_TOKEN）但不可达 ${giteaBaseUrl}；请确认 pnpm dev:up + gitea:init`,
        {
          cause: err
        }
      );
    });
    if (!probe.ok) {
      throw new Error(`Gitea 探测失败 status=${probe.status} @ ${giteaBaseUrl}`);
    }
    await probe.body?.cancel().catch(() => undefined);

    // ② 真 PG + 真 GiteaClient 装配 service（与 apps/api container 同形，唯一区别是测试自注入快照序列化器）。
    client = await createDbClient(loadDbPoolConfigFromEnv(process.env));
    const tx = createPgTransactions({ client, buildTenantDb, buildSystemDb });
    withTenantTransaction = tx.withTenantTransaction;
    withSystemTransaction = tx.withSystemTransaction;
    const { withIdempotentUnitOfWork } = createIdempotentUnitOfWork({
      withTenantTransaction: tx.withTenantTransaction
    });
    const giteaConfig = loadGiteaConfigFromEnv(process.env);
    giteaOrg = giteaConfig.org;
    gitea = createGiteaClient(giteaConfig);

    projectService = createProjectService({
      withTenantTransaction: tx.withTenantTransaction,
      withIdempotentUnitOfWork,
      gitRepoProvisioner: gitea,
      toProjectSnapshot: (p): unknown => ({ id: p.id, title: p.title })
    });
    chapterService = createChapterService({
      withTenantTransaction: tx.withTenantTransaction,
      withIdempotentUnitOfWork,
      gitContentStore: gitea,
      gitHistoryReader: gitea,
      contentSafetyService: createContentSafetyService([
        { term: "__content_safety_test_only__", severity: "critical", category: "test" }
      ]),
      toChapterSnapshot: (c): unknown => ({ id: c.id, chapter_number: c.chapterNumber, title: c.title }),
      toDraftDiscardSnapshot: draftDiscardToResponse,
      toChapterReviewDecisionSnapshot: (result): unknown => ({ id: result.chapter.id }),
      toChapterVersionSnapshot: (r): unknown => ({
        sha: r.version.gitRef,
        source: r.version.source,
        message: r.commitMessage
      }),
      toRuleConflictCurrent: (rule): unknown => ({ id: rule.id, revision: rule.revision }),
      toChapterConflictCurrent: (code, chapter): unknown => ({
        kind: code,
        chapter_id: chapter.id,
        revision: chapter.revision,
        draft_revision: chapter.draftRevision,
        git_ref: chapter.gitRef
      })
    });
    ready = true;
  });

  afterAll(async () => {
    for (const repo of createdRepos) {
      await deleteRepoBestEffort(giteaOrg, repo);
    }
    if (ready) await client.close();
  });

  // ── helpers ────────────────────────────────────────────────────────────────
  function mkReq(): RequestContext {
    return { requestId: createUuidV7(), traceId: createUuidV7(), startedAt: new Date() };
  }
  function mkOpts(operationType: OperationType): CommandContext {
    return { operationType, idempotencyKey: `${operationType}:${createUuidV7()}` };
  }

  function mkProjectCommand(title: string): CreateProjectCommand {
    return { title, templateId: "xuanhuan", guidanceLevel: "balanced", autoAdvance: false };
  }

  function rememberCreatedRepoPath(gitRepoPath: string): string {
    const prefix = "repos/";
    if (!gitRepoPath.startsWith(prefix) || gitRepoPath.length === prefix.length) {
      throw new Error(`测试收到非法 gitRepoPath：${gitRepoPath}`);
    }
    const repoName = gitRepoPath.slice(prefix.length);
    if (!createdRepos.includes(repoName)) createdRepos.push(repoName);
    return repoName;
  }

  function createRecoveryProjectService(
    uowTransaction: WithTenantTransaction,
    gitRepoProvisioner: GitRepoProvisioner
  ): ProjectService {
    const { withIdempotentUnitOfWork } = createIdempotentUnitOfWork({
      withTenantTransaction: uowTransaction
    });
    return createProjectService({
      withTenantTransaction,
      withIdempotentUnitOfWork,
      gitRepoProvisioner,
      toProjectSnapshot: (project): unknown => ({ id: project.id, title: project.title })
    });
  }

  async function readProjectRecoveryRow(ctx: TenantContext, idempotencyKey: string) {
    const rows = await client.system<
      {
        status: string;
        project_id: string | null;
        default_volume_id: string | null;
        resource_id: string | null;
      }[]
    >`
      select
        status,
        operation_context ->> 'project_id' as project_id,
        operation_context ->> 'default_volume_id' as default_volume_id,
        resource_id
      from idempotency_keys
      where tenant_id = ${ctx.tenantId}
        and user_id = ${ctx.userId}
        and idempotency_key = ${idempotencyKey}
    `;
    expect(rows).toHaveLength(1);
    const row = rows[0];
    if (row?.project_id === null || row?.project_id === undefined) {
      throw new Error("project.create recovery row 缺 project_id");
    }
    if (row.default_volume_id === null) {
      throw new Error("project.create recovery row 缺 default_volume_id");
    }
    return {
      status: row.status,
      projectId: row.project_id,
      defaultVolumeId: row.default_volume_id,
      resourceId: row.resource_id
    };
  }

  async function expectRealRepoExists(repoName: string): Promise<void> {
    const response = await fetch(
      `${giteaBaseUrl}/api/v1/repos/${encodeURIComponent(giteaOrg)}/${encodeURIComponent(repoName)}`,
      {
        headers: { authorization: `token ${giteaToken}` },
        signal: AbortSignal.timeout(3000)
      }
    );
    expect(response.status).toBe(200);
    await response.body?.cancel().catch(() => undefined);
  }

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

  // 走真 createProject → externalEffect 钩子调真 createRepo（建真仓 nm-platform/{projectId}）。返回 projectId（=真仓名）。
  async function createRealProject(ctx: TenantContext): Promise<ProjectId> {
    const out = await projectService.createProject(
      ctx,
      mkReq(),
      {
        title: `e2e-${createUuidV7().slice(0, 8)}`,
        templateId: "xuanhuan",
        guidanceLevel: "balanced",
        autoAdvance: false
      },
      mkOpts("project.create")
    );
    if (out.replayed) throw new Error("期望首次执行");
    createdRepos.push(out.result.id); // 真仓名 = projectId
    return out.result.id;
  }

  // 建章节（默认 BACKLOG）。
  async function createChapter(
    ctx: TenantContext,
    projectId: ProjectId,
    num: number,
    detailedOutline = "真实 Gitea 测试细纲"
  ): Promise<ChapterId> {
    const out = await chapterService.createChapter(
      ctx,
      mkReq(),
      { projectId, chapterNumber: num, title: `第${String(num)}章` },
      mkOpts("chapter.create")
    );
    if (out.replayed) throw new Error("期望首次执行");
    const chapter = out.result;
    const ruleId = createUuidV7();
    await withTenantTransaction(ctx, async (db) => {
      await db.rules.insertRule({
        id: ruleId,
        tenantId: ctx.tenantId,
        projectId,
        volumeId: chapter.volumeId,
        chapterNumber: num,
        detailedOutline,
        writingConstraints: {},
        hookDesign: {}
      });
      await db.reviewReports.insertReport({
        id: createUuidV7(),
        tenantId: ctx.tenantId,
        projectId,
        chapterId: chapter.id,
        reviewedChapterRevision: 1,
        reviewedGitRef: "abcdef123",
        reviewedRuleId: ruleId,
        reviewedRuleRevision: 1,
        reviewedAuthorIntentIds: [],
        conclusion: "pass",
        overallRecommendation: "continue",
        issues: []
      });
    });
    return out.result.id;
  }

  // 写 L2 草稿，返回新 draftRevision。
  async function saveDraft(
    ctx: TenantContext,
    chapterId: ChapterId,
    content: string,
    expected: number
  ): Promise<number> {
    const basis = await mustReadChapter(ctx, chapterId);
    const r = await withTenantTransaction(ctx, (db) =>
      db.chapters.saveDraft({
        chapterId,
        draftContentTemp: content,
        expectedRevision: basis.revision,
        expectedBaseGitRef: basis.gitRef,
        expectedDraftRevision: expected,
        draftSessionId: createUuidV7()
      })
    );
    return r.draftRevision;
  }

  async function mustReadChapter(ctx: TenantContext, chapterId: ChapterId) {
    const ch = await withTenantTransaction(ctx, (db) => db.chapters.findChapterById(chapterId));
    if (ch === null) throw new Error("章节应存在");
    return ch;
  }

  async function chapterEventKinds(ctx: TenantContext, chapterId: ChapterId): Promise<string[]> {
    const events = await withTenantTransaction(ctx, (db) =>
      db.eventStore.list({ entityRef: { kind: "chapter", id: chapterId }, limit: 50 })
    );
    return events.map((e) => e.kind);
  }

  // ── 矩阵 ─────────────────────────────────────────────────────────────────────
  defineCurrentApprovalHistory(async () => {
    const ctx = await seedTenant();
    const projectId = await createRealProject(ctx);
    const chapterId = await createChapter(ctx, projectId, 1);
    return {
      ctx,
      projectId,
      chapterId,
      client,
      chapterService,
      withTenantTransaction,
      seedDraft: (text, revision) => saveDraft(ctx, chapterId, text, revision)
    };
  });
  defineDraftCleanupRaces(async () => {
    const ctx = await seedTenant();
    const projectId = await createRealProject(ctx);
    const chapterId = await createChapter(ctx, projectId, 1);
    return { client, ctx, chapterId, store: gitea };
  });

  it("#371 两卷同号、两窗口和软删重建均不改变 Gitea 原件或计划归属", async () => {
    const ctx = await seedTenant();
    const projectId = await createRealProject(ctx);
    const detail = "桥头拾到🔑，留一封未拆的信。\r\n ";
    const chapterId = await createChapter(ctx, projectId, 18, detail);
    const chapter = await mustReadChapter(ctx, chapterId);
    const volumeId = createUuidV7();
    await client.system`insert into volumes(id,tenant_id,project_id,volume_number,title,chapter_range)
      values(${volumeId},${ctx.tenantId},${projectId},2,'后卷','[1,50)')`;
    const ruleId = await withTenantTransaction(
      ctx,
      async (db) => (await db.rules.listRules(projectId, { chapterNumber: 18, limit: 1 })).items[0]?.id
    );
    if (!ruleId) throw new Error("缺少原安排");
    const plans = createMaterialService({
      withTenantTransaction,
      ...createIdempotentUnitOfWork({ withTenantTransaction }),
      toChapterConflictCurrent,
      toRuleConflictCurrent: ruleRecordToResource,
      chapterService,
      toMaterialSnapshot: entryToResource,
      toOutlineConflictCurrent: outlineRecordToResource,
      toPlanSnapshot: planSummary
    });
    const original = { projectId, ruleId };
    const linked = await plans.confirmPlan(
      ctx,
      mkReq(),
      { ...original, chapterId, chapterRevision: chapter.revision, revision: 1 },
      mkOpts("material.confirm")
    );
    if (linked.replayed) throw new Error("关联被意外重放");
    const preparePlan = (volume: string, detailedOutline: string) =>
      withTenantTransaction(ctx, (db) =>
        db.rules.insertRule({
          id: createUuidV7(),
          tenantId: ctx.tenantId,
          projectId,
          volumeId: volume,
          chapterNumber: 1,
          detailedOutline,
          writingConstraints: {},
          hookDesign: {}
        })
      );
    const independent = await preparePlan(chapter.volumeId, "上卷预写");
    const create = (number: number, volume: string, plan?: string) =>
      chapterService.createChapter(
        ctx,
        mkReq(),
        {
          projectId,
          title: "同名",
          chapterNumber: number,
          volumeId: volume,
          ...(plan ? { ruleId: plan } : {})
        },
        mkOpts("chapter.create")
      );
    const race = await Promise.allSettled([
      create(1, chapter.volumeId, independent.id),
      create(1, chapter.volumeId, independent.id)
    ]);
    expect(race.filter((r) => r.status === "rejected")).toMatchObject([
      { reason: { code: "chapter.number_conflict" } }
    ]);
    const winner = race.find((r) => r.status === "fulfilled");
    if (!winner || winner.value.replayed) throw new Error("建章未分胜负");
    const otherId = winner.value.result.id;
    const next = await preparePlan(volumeId, "下卷预写");
    // 同一仓库的同一提交同时含这两份文件。只核对 SHA 会读错行文。
    const distractor = "同号章的正文。\n";
    const gitRepoPath = "repos/" + projectId;
    const wrongPath = "chapters/v01/ch001.md";
    const oldPath = "chapters/v01/ch018.md";
    await gitea.commitFile({
      gitRepoPath,
      filePath: wrongPath,
      content: distractor,
      contentHash: sha256Hex(distractor),
      message: "[author] edit: 另一章",
      author: { name: "x", email: "x@nm.local" }
    });
    async function publish(text: string) {
      const before = await mustReadChapter(ctx, chapterId);
      const draftRevision = await saveDraft(ctx, chapterId, text, before.draftRevision);
      const out = await chapterService.publish(
        ctx,
        mkReq(),
        {
          chapterId,
          chapterRevision: before.revision,
          draftRevision,
          baseGitRef: before.gitRef,
          commitMessage: "[author] edit: 原章",
          submitForReview: false
        },
        mkOpts("chapter.publish")
      );
      if (out.replayed) throw new Error("发布被意外重放");
      return out.result.version;
    }
    const first = "信上写着旧日的渡口。\n";
    const last = "信上写着旧日的渡口。\n桥头有一枚🔑。\n";
    const a = await publish(first);
    expect((await chapterService.getCatalog(ctx, projectId)).chapters).toMatchObject([
      { id: otherId, displayNumber: 1 },
      { id: chapterId, displayNumber: 2 }
    ]);
    // #372 前使用固定目录记录。换卷和切换编号后，再经真实发布链写第二版。
    await client.system`update chapters set volume_id=${volumeId},catalog_position=1 where id=${chapterId}`;
    await client.system`update projects set chapter_numbering='per_volume' where id=${projectId}`;
    const b = await publish(last);
    expect(b.id).not.toBe(a.id);
    expect(b.gitRef).not.toBe(a.gitRef);
    expect((await chapterService.getCatalog(ctx, projectId)).chapters).toMatchObject([
      { id: otherId, volumeId: chapter.volumeId, displayNumber: 1 },
      { id: chapterId, volumeId, displayNumber: 1 }
    ]);
    for (const [version, content] of [
      [a, first],
      [b, last]
    ] as const) {
      expect((await gitea.getFile(gitRepoPath, wrongPath, version.gitRef))?.content).toBe(distractor);
      expect((await gitea.getFile(gitRepoPath, oldPath, version.gitRef))?.content).toBe(content);
      expect(await chapterService.getVersion(ctx, chapterId, version.gitRef)).toMatchObject({
        version: { id: version.id, chapterId },
        content
      });
      await expect(chapterService.getVersion(ctx, otherId, version.gitRef)).rejects.toMatchObject({
        code: "gitea.version_not_found"
      });
    }
    expect(await chapterService.getChapterWithContent(ctx, chapterId)).toMatchObject({
      content: last,
      chapter: { filePath: oldPath }
    });
    expect(await plans.getPlan(ctx, original, linked.result.id)).toMatchObject({
      chapterId,
      ruleId,
      revision: 1,
      chapterRevision: 1,
      original: { volumeId: chapter.volumeId, detailedOutline: detail }
    });
    await client.system`update chapters set deleted_at=now() where id=${chapterId}`;
    await expect(create(18, volumeId)).rejects.toMatchObject({ code: "chapter.number_conflict" });
    await expect(chapterService.getVersion(ctx, chapterId, a.gitRef)).rejects.toMatchObject({
      code: "chapter.not_found"
    });
    const fresh = await create(19, volumeId);
    if (fresh.replayed) throw new Error("重建被意外重放");
    expect(fresh.result.filePath).toBe("chapters/v01/ch019.md");
    expect((await chapterService.getCatalog(ctx, projectId)).chapters).toMatchObject([
      { id: otherId, displayNumber: 1 },
      { id: fresh.result.id, displayNumber: 1 }
    ]);
    await expect(chapterService.getVersion(ctx, fresh.result.id, b.gitRef)).rejects.toMatchObject({
      code: "gitea.version_not_found"
    });
    await expect(chapterService.getChapterWithContent(ctx, fresh.result.id)).rejects.toMatchObject({
      code: "gitea.version_not_found"
    });
    expect((await gitea.getFile(gitRepoPath, oldPath, b.gitRef))?.content).toBe(last);
    for (const rule of [independent, next]) {
      expect((await plans.listPlans(ctx, { projectId, ruleId: rule.id }, { limit: 10 })).items).toEqual([]);
    }
    expect((await plans.listPlans(ctx, original, { limit: 10 })).items).toMatchObject([
      { id: linked.result.id, chapterId }
    ]);
    expect(
      await client.system`select c.file_path,v.id from chapters c join chapter_versions v on v.chapter_id=c.id
      where c.id=${chapterId} order by v.created_at,v.id`
    ).toEqual([
      { file_path: oldPath, id: a.id },
      { file_path: oldPath, id: b.id }
    ]);
  });

  it("#73 真 Gitea/PG：建仓成功后 tx2 失败，同 key 重试只复用首次 project/default-volume/path", async () => {
    const ctx = await seedTenant();
    const opts = mkOpts("project.create");
    const command = mkProjectCommand(`tx2-recovery-${createUuidV7().slice(0, 8)}`);
    const paths: string[] = [];
    const trackingProvisioner: GitRepoProvisioner = {
      createRepo: async (input) => {
        paths.push(input.gitRepoPath);
        await gitea.createRepo(input); // 真 Gitea：首次 201，重试同名仓 409=create-or-get 成功。
        rememberCreatedRepoPath(input.gitRepoPath);
      },
      deleteRepo: (input) => gitea.deleteRepo(input)
    };

    let transactionCalls = 0;
    const failTx2Once: WithTenantTransaction = (transactionCtx, fn) => {
      transactionCalls += 1;
      // #94 后 createProject 在 tx2 前增加恢复短事务：1=begin，2=recover(not_found)，3=tx2。
      if (transactionCalls === 3) {
        return Promise.reject(new Error("injected real-PG tx2 failure after real repo creation"));
      }
      return withTenantTransaction(transactionCtx, fn);
    };
    const recoveryService = createRecoveryProjectService(failTx2Once, trackingProvisioner);

    await expect(recoveryService.createProject(ctx, mkReq(), command, opts)).rejects.toThrow(
      "injected real-PG tx2 failure after real repo creation"
    );
    const failed = await readProjectRecoveryRow(ctx, opts.idempotencyKey);
    expect(failed).toMatchObject({ status: "failed_retryable", resourceId: null });
    expect(paths).toEqual([`repos/${failed.projectId}`]);
    await expectRealRepoExists(failed.projectId);

    const recovered = await recoveryService.createProject(ctx, mkReq(), command, opts);
    if (recovered.replayed) throw new Error("failed_retryable reclaim 应重新执行");
    expect(paths).toEqual([`repos/${failed.projectId}`, `repos/${failed.projectId}`]);
    expect(recovered.result.id).toBe(failed.projectId);
    expect(recovered.result.gitRepoPath).toBe(`repos/${failed.projectId}`);
    const defaultVolume = await withTenantTransaction(ctx, (db) =>
      db.volumes.findDefaultByProject(recovered.result.id)
    );
    expect(defaultVolume?.id).toBe(failed.defaultVolumeId);
    expect(await readProjectRecoveryRow(ctx, opts.idempotencyKey)).toEqual({
      status: "succeeded",
      projectId: failed.projectId,
      defaultVolumeId: failed.defaultVolumeId,
      resourceId: failed.projectId
    });
    await expectRealRepoExists(failed.projectId); // 同一 org/name 在 Gitea 唯一；两次调用同 path，故只有这一仓。

    const replay = await recoveryService.createProject(ctx, mkReq(), command, opts);
    expect(replay.replayed).toBe(true);
    expect(paths).toHaveLength(2); // 成功 replay 不再触碰真 Gitea。
  });

  it("#73 真 Gitea/PG：仓已创建但响应丢失，同 key 重试命中同仓而非创建第二仓", async () => {
    const ctx = await seedTenant();
    const opts = mkOpts("project.create");
    const command = mkProjectCommand(`lost-response-${createUuidV7().slice(0, 8)}`);
    const paths: string[] = [];
    let loseFirstResponse = true;
    const responseLossProvisioner: GitRepoProvisioner = {
      createRepo: async (input) => {
        paths.push(input.gitRepoPath);
        await gitea.createRepo(input); // 先让真 Gitea 完成建仓。
        rememberCreatedRepoPath(input.gitRepoPath);
        if (loseFirstResponse) {
          loseFirstResponse = false;
          throw new Error("injected response loss after real Gitea create");
        }
      },
      deleteRepo: (input) => gitea.deleteRepo(input)
    };
    const recoveryService = createRecoveryProjectService(withTenantTransaction, responseLossProvisioner);

    await expect(recoveryService.createProject(ctx, mkReq(), command, opts)).rejects.toThrow(
      "injected response loss after real Gitea create"
    );
    const failed = await readProjectRecoveryRow(ctx, opts.idempotencyKey);
    expect(failed).toMatchObject({ status: "failed_retryable", resourceId: null });
    expect(paths).toEqual([`repos/${failed.projectId}`]);
    await expectRealRepoExists(failed.projectId);

    const recovered = await recoveryService.createProject(ctx, mkReq(), command, opts);
    if (recovered.replayed) throw new Error("failed_retryable reclaim 应重新执行");
    expect(paths).toEqual([`repos/${failed.projectId}`, `repos/${failed.projectId}`]);
    expect(recovered.result.id).toBe(failed.projectId);
    expect(recovered.result.gitRepoPath).toBe(`repos/${failed.projectId}`);
    const defaultVolume = await withTenantTransaction(ctx, (db) =>
      db.volumes.findDefaultByProject(recovered.result.id)
    );
    expect(defaultVolume?.id).toBe(failed.defaultVolumeId);
    expect(await readProjectRecoveryRow(ctx, opts.idempotencyKey)).toEqual({
      status: "succeeded",
      projectId: failed.projectId,
      defaultVolumeId: failed.defaultVolumeId,
      resourceId: failed.projectId
    });
    await expectRealRepoExists(failed.projectId);

    const replay = await recoveryService.createProject(ctx, mkReq(), command, opts);
    expect(replay.replayed).toBe(true);
    expect(paths).toHaveLength(2);
  });

  it("真 Gitea 全链路：发布、读取、回退和再次送审，在审期间保留同一正文", async () => {
    const ctx = await seedTenant();
    const projectId = await createRealProject(ctx);
    const chapterId = await createChapter(ctx, projectId, 1, "章".repeat(2_000));

    // v1 发布：首发文件不存在 → getFile 404 → 创建文件分支（§4.1 review #5），真 commit。
    const v1 = "第一章初稿正文。\n开篇。\n";
    const dr1 = await saveDraft(ctx, chapterId, v1, 1);
    const pub1 = await chapterService.publish(
      ctx,
      mkReq(),
      {
        chapterId,
        chapterRevision: 1,
        draftRevision: dr1,
        baseGitRef: null,
        commitMessage: "[author] edit: v1",
        submitForReview: false
      },
      mkOpts("chapter.publish")
    );
    if (pub1.replayed) throw new Error("期望首次执行");
    const sha1 = pub1.result.version.gitRef;
    expect(sha1).toMatch(/^[0-9a-f]{40}$/); // 真 Gitea SHA-1 = 40 hex（fake 用 64 hex；此处锁真实形态）
    expect(pub1.result.version.source).toBe("author");
    const afterPub1 = await mustReadChapter(ctx, chapterId);
    expect(afterPub1.gitRef).toBe(sha1);
    expect(afterPub1.draftContentTemp).toBeNull(); // publish 清草稿
    expect(afterPub1.draftSessionId).toBeNull();
    expect(afterPub1.draftUpdatedAt).toBeNull();
    expect(afterPub1.draftRevision).toBe(dr1 + 1);

    // versions：PG 行权威 + 真 Gitea 拼 commit message（D5）。
    const versions1 = await chapterService.listVersions(ctx, chapterId, { limit: 50 });
    expect(versions1.items.map((i) => i.version.gitRef)).toEqual([sha1]);
    expect(versions1.items[0]?.commitMessage).toBe("[author] edit: v1");

    // getVersion：真 Gitea 取正文，往返一致（base64 编解码 + 中文 utf8）。
    const got1 = await chapterService.getVersion(ctx, chapterId, sha1);
    expect(got1.content).toBe(v1);
    expect(got1.commitMessage).toBe("[author] edit: v1");
    // GET chapter include_content=true 的 service 读链：按当前 git_ref 从真 Gitea 取正文。
    await expect(chapterService.getChapterWithContent(ctx, chapterId)).resolves.toMatchObject({
      chapter: { id: chapterId, gitRef: sha1 },
      content: v1
    });

    // v2 发布（多一行 → 新 commit）。
    const v2 = "第一章初稿正文。\n开篇。\n新增第三段。\n";
    const dr2 = await saveDraft(ctx, chapterId, v2, afterPub1.draftRevision);
    const pub2 = await chapterService.publish(
      ctx,
      mkReq(),
      {
        chapterId,
        chapterRevision: afterPub1.revision,
        draftRevision: dr2,
        baseGitRef: sha1,
        commitMessage: "[author] edit: v2",
        submitForReview: false
      },
      mkOpts("chapter.publish")
    );
    if (pub2.replayed) throw new Error("期望首次执行");
    const sha2 = pub2.result.version.gitRef;
    expect(sha2).not.toBe(sha1);

    // diff(v1,v2)：真两版正文在 TS 端算 → 仅新增 1 行（第三段）。
    const diff = await chapterService.diffVersions(ctx, chapterId, sha1, sha2);
    expect(diff.truncated).toBe(false);
    expect(diff.addedLines).toBe(1);
    expect(diff.removedLines).toBe(0);
    expect(diff.diffUnified).toContain("新增第三段");

    // revert 到 v1：新前向 commit（内容 == v1），source=revert，chapter.reverted。
    const beforeRevert = await mustReadChapter(ctx, chapterId);
    const rev = await chapterService.revert(
      ctx,
      mkReq(),
      {
        chapterId,
        chapterRevision: beforeRevert.revision,
        targetSha: sha1,
        commitMessage: "[author] revert: 回到 v1",
        submitForReview: false
      },
      mkOpts("chapter.revert")
    );
    if (rev.replayed) throw new Error("期望首次执行");
    const shaR = rev.result.version.gitRef;
    expect(new Set([pub1.result.version.id, pub2.result.version.id, rev.result.version.id]).size).toBe(3);
    for (const published of [pub1.result, pub2.result, rev.result]) {
      expect(published.chapter.currentVersionId).toBe(published.version.id);
    }
    expect((await mustReadChapter(ctx, chapterId)).currentVersionId).toBe(rev.result.version.id);
    expect(rev.result.version.source).toBe("revert");
    expect(shaR).not.toBe(sha1); // 新 commit（非 git reset 回旧 sha）
    expect(shaR).not.toBe(sha2);
    expect((await chapterService.getVersion(ctx, chapterId, shaR)).content).toBe(v1); // 恢复出 v1 正文
    const kinds = await chapterEventKinds(ctx, chapterId);
    expect(kinds).toContain("chapter.published");
    expect(kinds).toContain("chapter.reverted");

    // 从有历史报告的 USER_REVIEW 发起同内容复审，2,000 个汉字的基线会超过原 4 KiB 上限。
    await client.system`UPDATE chapters SET status = 'USER_REVIEW', revision = revision + 1 WHERE id = ${chapterId}`;
    const prior = await chapterService.getChapterDetail(ctx, chapterId);
    const ruleId = prior.latestReview?.reviewedRuleId;
    if (ruleId == null) throw new Error("缺少已审核 Rule");
    const submit = await chapterService.revert(
      ctx,
      mkReq(),
      {
        chapterId,
        chapterRevision: prior.chapter.revision,
        targetSha: shaR,
        commitMessage: "按原稿复审",
        submitForReview: true,
        reviewRuleId: ruleId,
        reviewRuleRevision: 1
      },
      mkOpts("chapter.revert")
    );
    if (submit.replayed) throw new Error("复审应首次执行");
    const reviewing = await chapterService.getChapterDetail(ctx, chapterId);
    expect(reviewing.autoReview).toMatchObject({ status: "queued" });
    const workbench = await chapterService.getWorkbench(ctx, chapterId);
    expect(workbench.chapter.currentVersionId).toBe(rev.result.version.id);
    expect(workbench.review).toEqual(reviewing.autoReview);
    expect(workbench.report).toBeNull();
    expect(workbench.approval).toBeNull();
    const noReview = {
      chapterId,
      chapterRevision: reviewing.chapter.revision,
      commitMessage: "回退",
      submitForReview: false
    };
    await expect(
      chapterService.revert(ctx, mkReq(), { ...noReview, targetSha: sha2 }, mkOpts("chapter.revert"))
    ).rejects.toMatchObject({ code: "chapter.edit_not_allowed" });
    await expect(
      chapterService.revert(ctx, mkReq(), { ...noReview, targetSha: sha1 }, mkOpts("chapter.revert"))
    ).resolves.toMatchObject({ replayed: false, result: { version: { gitRef: shaR } } });
    expect(await gitea.getFile(`repos/${projectId}`, "chapters/v01/ch001.md", "main")).toMatchObject({
      content: v1,
      lastCommitSha: shaR
    });
    expect(await chapterService.getChapterDetail(ctx, chapterId)).toEqual(reviewing);

    // 旧版已审核章节可能带着两个物理流完成升级。两个操作都将改变正文，错误必须发生在推送前。
    await client.system`UPDATE chapters SET status='APPROVED',revision=revision+1 WHERE id=${chapterId}`;
    await client.system`INSERT INTO event_store
      (event_id, tenant_id, project_id, stream_id, stream_revision, kind, actor_type, entity_ref, payload, cause_event_id, git_ref)
      SELECT ${createUuidV7()},tenant_id,project_id,upper(stream_id),1,kind,actor_type,entity_ref,payload,cause_event_id,git_ref
      FROM event_store WHERE project_id=${projectId} AND kind='review.auto_requested'`;
    const changedDraft = await saveDraft(
      ctx,
      chapterId,
      "修改后待复审的正文",
      reviewing.chapter.draftRevision
    );
    const before = await mustReadChapter(ctx, chapterId);
    const retry = {
      chapterId,
      chapterRevision: before.revision,
      submitForReview: true,
      reviewRuleId: ruleId,
      reviewRuleRevision: 1,
      commitMessage: "再次送审"
    };
    await expect(
      chapterService.publish(
        ctx,
        mkReq(),
        {
          ...retry,
          draftRevision: changedDraft,
          baseGitRef: shaR
        },
        mkOpts("chapter.publish")
      )
    ).rejects.toMatchObject({ code: "system.unknown" });
    await expect(
      chapterService.revert(
        ctx,
        mkReq(),
        {
          ...retry,
          targetSha: sha2
        },
        mkOpts("chapter.revert")
      )
    ).rejects.toMatchObject({ code: "system.unknown" });
    expect(await gitea.getFile(`repos/${projectId}`, "chapters/v01/ch001.md", "main")).toMatchObject({
      content: v1,
      lastCommitSha: shaR
    });
    expect(await mustReadChapter(ctx, chapterId)).toEqual(before);
  });

  it.each(["publish", "revert"] as const)("真 Gitea %s 后 Rule 并发变更时 PG 拒绝跳过审核", async (mode) => {
    const ctx = await seedTenant();
    const projectId = await createRealProject(ctx);
    const chapterId = await createChapter(ctx, projectId, 1);
    const draft1 = await saveDraft(ctx, chapterId, "第一版", 1);
    const first = await chapterService.publish(
      ctx,
      mkReq(),
      {
        chapterId,
        chapterRevision: 1,
        draftRevision: draft1,
        baseGitRef: null,
        commitMessage: "第一版",
        submitForReview: false
      },
      mkOpts("chapter.publish")
    );
    if (first.replayed) throw new Error("首发应首次执行");
    const firstSha = first.result.version.gitRef;
    const afterFirst = await mustReadChapter(ctx, chapterId);
    const draft2 = await saveDraft(ctx, chapterId, "第二版", afterFirst.draftRevision);
    const second = await chapterService.publish(
      ctx,
      mkReq(),
      {
        chapterId,
        chapterRevision: afterFirst.revision,
        draftRevision: draft2,
        baseGitRef: firstSha,
        commitMessage: "第二版",
        submitForReview: false
      },
      mkOpts("chapter.publish")
    );
    if (second.replayed) throw new Error("第二次发布应首次执行");
    let before = await mustReadChapter(ctx, chapterId);
    if (mode === "publish") {
      await saveDraft(ctx, chapterId, "并发期间的新草稿", before.draftRevision);
      before = await mustReadChapter(ctx, chapterId);
    }
    const detail = await chapterService.getChapterDetail(ctx, chapterId);
    const ruleId = detail.latestReview?.reviewedRuleId;
    if (ruleId == null) throw new Error("缺少已审核 Rule");
    const { withIdempotentUnitOfWork } = createIdempotentUnitOfWork({ withTenantTransaction });
    const rules = createRuleService({
      withTenantTransaction,
      withIdempotentUnitOfWork,
      toRuleSnapshot: (rule) => ({ id: rule.id, revision: rule.revision })
    });
    let committedSha: string | undefined;
    const raceService = createChapterService({
      withTenantTransaction,
      withIdempotentUnitOfWork,
      gitContentStore: {
        getFile: (...args) => gitea.getFile(...args),
        commitFile: async (input) => {
          const result = await gitea.commitFile(input);
          committedSha = result.sha;
          await rules.patchRule(ctx, mkReq(), { ruleId, revision: 1, detailedOutline: "并发修改细纲" });
          return result;
        }
      },
      gitHistoryReader: gitea,
      contentSafetyService: createContentSafetyService([
        { term: "__content_safety_test_only__", severity: "critical", category: "test" }
      ]),
      toChapterSnapshot: (chapter) => ({ id: chapter.id }),
      toDraftDiscardSnapshot: draftDiscardToResponse,
      toChapterReviewDecisionSnapshot: (result) => ({ id: result.chapter.id }),
      toChapterVersionSnapshot: (result) => ({ sha: result.version.gitRef }),
      toRuleConflictCurrent: (rule) => ({ id: rule.id, revision: rule.revision }),
      toChapterConflictCurrent: (_code, chapter) => ({ id: chapter.id, revision: chapter.revision })
    });
    const operation = mode === "publish" ? "chapter.publish" : "chapter.revert";
    const opts = mkOpts(operation);
    const common = {
      chapterId,
      chapterRevision: before.revision,
      commitMessage: "并发写入",
      submitForReview: false
    };
    const write = () =>
      mode === "publish"
        ? raceService.publish(
            ctx,
            mkReq(),
            { ...common, draftRevision: before.draftRevision, baseGitRef: before.gitRef },
            opts
          )
        : raceService.revert(ctx, mkReq(), { ...common, targetSha: firstSha }, opts);
    await expect(write()).rejects.toMatchObject({ code: "review.intent_requires_review" });
    expect(committedSha).toBeDefined();
    expect(await mustReadChapter(ctx, chapterId)).toEqual(before);
    expect(
      await withTenantTransaction(ctx, (db) => db.chapterVersions.findByGitRef(chapterId, committedSha ?? ""))
    ).toBeNull();
    expect(await write()).toMatchObject({
      replayed: true,
      responseBody: { error_code: "review.intent_requires_review" }
    });
    const head = await gitea.getFile(`repos/${projectId}`, "chapters/v01/ch001.md", "main");
    expect(head?.lastCommitSha).toBe(committedSha);
    expect(head?.content).toBe(mode === "publish" ? "并发期间的新草稿" : "第一版");
  });

  it("#87 真 Gitea：50 个登记版本夹 1 个孤儿，最大页仍补全全部 commit message", async () => {
    const ctx = await seedTenant();
    const projectId = await createRealProject(ctx);
    const chapterId = await createChapter(ctx, projectId, 1);
    const repoPath = `repos/${projectId}`;
    const filePath = "chapters/v01/ch001.md";
    const expectedMessages = new Map<string, string>();

    const appendCommit = async (index: number, registered: boolean): Promise<string> => {
      const content = `real-max-page-version-${String(index)}`;
      const message = registered
        ? `[author] edit: real-max-page-${String(index)}`
        : "[author] edit: real-orphan";
      const commit = await gitea.commitFile({
        gitRepoPath: repoPath,
        filePath,
        content,
        contentHash: sha256Hex(content),
        message,
        author: { name: "分页验收", email: `${ctx.userId}@nm.local` }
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
    await appendCommit(0, false);
    await appendCommit(50, true);

    const versions = await chapterService.listVersions(ctx, chapterId, { limit: 50 });
    expect(versions.items).toHaveLength(50);
    expect(new Set(versions.items.map((item) => item.version.gitRef))).toEqual(
      new Set(expectedMessages.keys())
    );
    for (const item of versions.items) {
      expect(item.commitMessage).toBe(expectedMessages.get(item.version.gitRef));
    }
  }, 60_000);

  it("真 Gitea + 同事务版本：历史窗口缺项时按精确 SHA 补全 message", async () => {
    const ctx = await seedTenant();
    const projectId = await createRealProject(ctx);
    const chapterId = await createChapter(ctx, projectId, 1);
    const repoPath = `repos/${projectId}`;
    const filePath = "chapters/v01/ch001.md";
    const appendCommit = async (index: number): Promise<string> => {
      const content = `fallback-version-${String(index)}`;
      const commit = await gitea.commitFile({
        gitRepoPath: repoPath,
        filePath,
        content,
        contentHash: sha256Hex(content),
        message: `[author] edit: fallback-${String(index)}`,
        author: { name: "补查验收", email: `${ctx.userId}@nm.local` }
      });
      return commit.sha;
    };
    const older = await appendCommit(0);
    for (let index = 1; index <= 12; index += 1) await appendCommit(index);
    const newer = await appendCommit(13);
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
    const history = vi.spyOn(gitea, "listCommits");
    try {
      const page = await chapterService.listVersions(ctx, chapterId, { limit: 50 });
      expect(page.items).toHaveLength(2);
      expect(new Map(page.items.map((item) => [item.version.gitRef, item.commitMessage]))).toEqual(
        new Map([
          [older, "[author] edit: fallback-0"],
          [newer, "[author] edit: fallback-13"]
        ])
      );
      expect(page.items[0]?.version.createdAt).toEqual(page.items[1]?.version.createdAt);
      expect(history).toHaveBeenCalledTimes(2);
      expect(history.mock.calls[0]?.[2].limit).toBe(12);
      expect(history.mock.calls[1]?.[2].limit).toBe(1);
    } finally {
      history.mockRestore();
    }
  }, 60_000);

  it("幂等重放：同 Idempotency-Key 重发 publish → 复用真 SHA、不重复 commit/版本行", async () => {
    const ctx = await seedTenant();
    const projectId = await createRealProject(ctx);
    const chapterId = await createChapter(ctx, projectId, 1);
    const dr = await saveDraft(ctx, chapterId, "稳定正文。\n", 1);
    const opts = mkOpts("chapter.publish");
    const cmd = {
      chapterId,
      chapterRevision: 1,
      draftRevision: dr,
      baseGitRef: null,
      commitMessage: "[author] edit: once",
      submitForReview: false
    };
    const first = await chapterService.publish(ctx, mkReq(), cmd, opts);
    if (first.replayed) throw new Error("期望首次执行");
    const sha = first.result.version.gitRef;

    const second = await chapterService.publish(ctx, mkReq(), cmd, opts); // 同 key 同 hash
    expect(second.replayed).toBe(true);
    if (second.replayed) {
      expect(second.responseStatus).toBe(201);
      expect(second.responseBody).toEqual({ sha, source: "author", message: "[author] edit: once" });
    }
    // 版本行不重复（content_hash 复用真 SHA）：listVersions 仍 1 条。
    const versions = await chapterService.listVersions(ctx, chapterId, { limit: 50 });
    expect(versions.items.length).toBe(1);
    expect(versions.items[0]?.version.gitRef).toBe(sha);
  });

  it("无变化发布：内容 == 已发布版本 → reused 真 SHA、无新 commit、清草稿、不新增版本行（D10）", async () => {
    const ctx = await seedTenant();
    const projectId = await createRealProject(ctx);
    const chapterId = await createChapter(ctx, projectId, 1);
    const content = "不变的正文。\n";
    const dr1 = await saveDraft(ctx, chapterId, content, 1);
    const first = await chapterService.publish(
      ctx,
      mkReq(),
      {
        chapterId,
        chapterRevision: 1,
        draftRevision: dr1,
        baseGitRef: null,
        commitMessage: "[author] edit: v1",
        submitForReview: false
      },
      mkOpts("chapter.publish")
    );
    if (first.replayed) throw new Error("期望首次执行");
    const sha = first.result.version.gitRef;
    const afterFirst = await mustReadChapter(ctx, chapterId);

    // 再写同样内容草稿，不同幂等 key 再发布 → 真 Gitea content_hash 命中 → reused、不新 commit。
    const dr2 = await saveDraft(ctx, chapterId, content, afterFirst.draftRevision);
    const second = await chapterService.publish(
      ctx,
      mkReq(),
      {
        chapterId,
        chapterRevision: afterFirst.revision,
        draftRevision: dr2,
        baseGitRef: sha,
        commitMessage: "[author] edit: again",
        submitForReview: false
      },
      mkOpts("chapter.publish")
    );
    if (second.replayed) throw new Error("期望首次执行（不同 key）");
    expect(second.result.version.gitRef).toBe(sha); // 复用真 last_commit_sha（非新 commit）

    const ch = await mustReadChapter(ctx, chapterId);
    expect(ch.gitRef).toBe(sha); // 主行 git_ref 不变
    expect(ch.revision).toBe(afterFirst.revision); // 无变化短路不动主行 revision
    expect(ch.draftContentTemp).toBeNull(); // 草稿仍被清（D10 / review #1）
    expect(ch.draftSessionId).toBeNull();
    expect(ch.draftUpdatedAt).toBeNull();
    expect(ch.draftRevision).toBe(dr2 + 1);
    const versions = await chapterService.listVersions(ctx, chapterId, { limit: 50 });
    expect(versions.items.length).toBe(1); // 不新增版本行
  });

  it("崩溃自愈：真 Gitea 已有 commit 但 PG 无版本行 → 复用真 SHA 补登版本行 + 事件（§3.5-③）", async () => {
    const ctx = await seedTenant();
    const projectId = await createRealProject(ctx);
    const chapterId = await createChapter(ctx, projectId, 1);
    const content = "自愈正文。\n";
    const dr = await saveDraft(ctx, chapterId, content, 1);
    // 模拟「上次 commit 成功但 PG tx2 回滚」：直接经真 GiteaClient 提交该章节文件，PG 侧无版本行 / 主行 git_ref 仍 null。
    const orphan = await gitea.commitFile({
      gitRepoPath: `repos/${projectId}`,
      filePath: "chapters/v01/ch001.md",
      content,
      contentHash: sha256Hex(content),
      message: "[author] edit: orphan",
      author: { name: "x", email: "x@nm.local" }
    });
    expect(orphan.reused).toBe(false); // 首次真 commit
    expect(orphan.sha).toMatch(/^[0-9a-f]{40}$/);

    // publish 同内容草稿 → 真 Gitea content_hash 命中 → reused 复用 orphan.sha；fall-through 补登版本行 + 事件。
    const out = await chapterService.publish(
      ctx,
      mkReq(),
      {
        chapterId,
        chapterRevision: 1,
        draftRevision: dr,
        baseGitRef: null,
        commitMessage: "[author] edit: 自愈",
        submitForReview: false
      },
      mkOpts("chapter.publish")
    );
    if (out.replayed) throw new Error("期望首次执行");
    expect(out.result.version.gitRef).toBe(orphan.sha); // 复用真 SHA，不重复 commit
    const v = await withTenantTransaction(ctx, (db) =>
      db.chapterVersions.findByGitRef(chapterId, orphan.sha)
    );
    expect(v).not.toBeNull(); // 版本行补登
    expect(await chapterEventKinds(ctx, chapterId)).toContain("chapter.published");
    expect((await mustReadChapter(ctx, chapterId)).gitRef).toBe(orphan.sha); // 主行推进到该 sha
  });

  it("冲突 commit 前拒（真 Gitea 无孤儿）+ 跨租户 404", async () => {
    const ctxA = await seedTenant();
    const ctxB = await seedTenant();
    const projectId = await createRealProject(ctxA);
    const chapterId = await createChapter(ctxA, projectId, 1);
    const dr = await saveDraft(ctxA, chapterId, "正文。\n", 1);
    const pub = await chapterService.publish(
      ctxA,
      mkReq(),
      {
        chapterId,
        chapterRevision: 1,
        draftRevision: dr,
        baseGitRef: null,
        commitMessage: "[author] edit: v1",
        submitForReview: false
      },
      mkOpts("chapter.publish")
    );
    if (pub.replayed) throw new Error("期望首次执行");
    const sha = pub.result.version.gitRef;

    // 过期 chapterRevision 再发布 → revision_conflict，钩子读阶段拒（未触碰 Gitea）。
    const before = await mustReadChapter(ctxA, chapterId);
    const drStale = await saveDraft(ctxA, chapterId, "改了正文。\n", before.draftRevision);
    await expect(
      chapterService.publish(
        ctxA,
        mkReq(),
        {
          chapterId,
          chapterRevision: 999,
          draftRevision: drStale,
          baseGitRef: sha,
          commitMessage: "[author] edit: stale",
          submitForReview: false
        },
        mkOpts("chapter.publish")
      )
    ).rejects.toMatchObject({ code: "chapter.revision_conflict" });

    // 真 Gitea 无孤儿：HEAD 仍是首发 commit、版本行仍 1 条。
    const headFile = await gitea.getFile(`repos/${projectId}`, "chapters/v01/ch001.md", "main");
    expect(headFile?.lastCommitSha).toBe(sha);
    const versions = await chapterService.listVersions(ctxA, chapterId, { limit: 50 });
    expect(versions.items.length).toBe(1);

    // 跨租户 B 发布 A 的章节 → chapter.not_found（RLS + service 双保险）。
    const afterStale = await mustReadChapter(ctxA, chapterId);
    await expect(
      chapterService.publish(
        ctxB,
        mkReq(),
        {
          chapterId,
          chapterRevision: afterStale.revision,
          draftRevision: afterStale.draftRevision,
          baseGitRef: sha,
          commitMessage: "[author] edit: x",
          submitForReview: false
        },
        mkOpts("chapter.publish")
      )
    ).rejects.toMatchObject({ code: "chapter.not_found" });
  });
});
