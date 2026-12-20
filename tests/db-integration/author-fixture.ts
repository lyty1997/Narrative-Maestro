/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：让虚构作者经实际会话、Hono 与隔离 PostgreSQL 操作样书，按仓库、路径和提交号提供固定原文。
 */

import {
  buildSystemDb,
  buildTenantDb,
  createAuthService,
  createChapterService,
  createContentSafetyService,
  createDbClient,
  createIdempotentUnitOfWork,
  createPgTransactions,
  createRuleService,
  createOutlineService,
  createMaterialService,
  loadDbPoolConfigFromEnv,
  type TenantContext,
  type DbClient,
  type WithTenantTransaction
} from "@narrative-maestro/core";
import { readSseChunks } from "./writer-sse.ts";
import { createUuidV7 } from "@narrative-maestro/shared";
import { createApp, type AppDeps } from "../../apps/api/src/app.ts";
import { loadAppConfig } from "../../apps/api/src/config/env.ts";
import {
  chapterDetailToResource,
  chapterRecordToResource,
  chapterPublishResultToVersionResource,
  adoptionToReceipt,
  draftDiscardToResponse,
  toChapterConflictCurrent
} from "../../apps/api/src/lib/wire/chapter-mapper.ts";
import {
  outlineRecordToResource,
  outlineDeleteToResponse
} from "../../apps/api/src/lib/wire/outline-mapper.ts";
import { planSummary, entryToResource } from "../../apps/api/src/lib/wire/material-mapper.ts";
import { ruleRecordToResource } from "../../apps/api/src/lib/wire/rule-mapper.ts";

export interface AuthorBook extends TenantContext {
  readonly cookie: string;
  readonly project: string;
  readonly volume: string;
  readonly p: string;
}
export interface AuthorFixture {
  readonly sql: DbClient["system"];
  readonly appSql: DbClient["app"];
  readonly tx: WithTenantTransaction;
  readonly files: Map<string, string>;
  readonly author: () => Promise<AuthorBook>;
  readonly relogin: (book: AuthorBook) => Promise<AuthorBook>;
  readonly request: (
    who: AuthorBook,
    path: string,
    body?: unknown,
    key?: string,
    method?: string,
    csrf?: string
  ) => Promise<{ status: number; body: unknown; cache: string | null }>;
  readonly close: () => Promise<void>;
}

export async function openAuthorFixture(
  materialClock?: () => Date,
  writerGenerationService?: AppDeps["writerGenerationService"],
  services?: (tx: WithTenantTransaction, chapterService: AppDeps["chapterService"]) => Partial<AppDeps>
): Promise<AuthorFixture> {
  const client = await createDbClient(loadDbPoolConfigFromEnv(process.env));
  try {
    const tx = createPgTransactions({
      client,
      buildSystemDb,
      buildTenantDb: (t) => buildTenantDb(t, materialClock)
    });
    const authService = createAuthService({ ...tx, sessionTtlMs: 86400000 });
    const uow = createIdempotentUnitOfWork(tx);
    const files = new Map<string, string>();
    const contentSafetyService = createContentSafetyService([
      { term: "示例拦截词", category: "fixture", severity: "critical" }
    ]);
    const chapterService = createChapterService({
      ...tx,
      ...uow,
      gitContentStore: {
        getFile(repo, path, ref) {
          const content = files.get(`${repo}:${path}:${ref}`);
          return Promise.resolve(
            content === undefined ? null : { content, blobSha: "f".repeat(40), lastCommitSha: ref }
          );
        },
        commitFile: () => Promise.reject(new Error("不应写文件"))
      },
      gitHistoryReader: {
        listCommits: (_repo, _path, { ref }) => Promise.resolve([{ sha: ref, message: "留存版本" }])
      },
      contentSafetyService,
      toChapterSnapshot: chapterRecordToResource,
      toDraftDiscardSnapshot: draftDiscardToResponse,
      toChapterReviewDecisionSnapshot: chapterDetailToResource,
      toChapterConflictCurrent,
      toRuleConflictCurrent: ruleRecordToResource,
      toChapterVersionSnapshot: chapterPublishResultToVersionResource
    });
    const config = loadAppConfig({ NODE_ENV: "test" });
    // 只接本夹具实际请求的业务路由，模型与外部存储写端口不可达。
    const ruleService = createRuleService({ ...tx, ...uow, toRuleSnapshot: ruleRecordToResource });
    const outlineService = createOutlineService({
      ...tx,
      ...uow,
      toOutlineSnapshot: outlineRecordToResource,
      toOutlineDeleteSnapshot: outlineDeleteToResponse
    });
    const materialService = createMaterialService({
      ...tx,
      ...uow,
      toChapterConflictCurrent,
      toRuleConflictCurrent: ruleRecordToResource,
      chapterService,
      toAdoptionSnapshot: adoptionToReceipt,
      contentSafetyService,
      toMaterialSnapshot: entryToResource,
      toOutlineConflictCurrent: outlineRecordToResource,
      toPlanSnapshot: planSummary
    });
    const app = createApp({
      config,
      authService,
      chapterService,
      ruleService,
      outlineService,
      materialService,
      writerGenerationService,
      ...services?.(tx.withTenantTransaction, chapterService)
    } as AppDeps);
    const sql = client.system;
    return {
      sql,
      appSql: client.app,
      tx: tx.withTenantTransaction,
      files,
      close: () => client.close(),
      async author() {
        const session = await authService.startSession({
          email: `${createUuidV7()}@example.test`,
          name: "作者"
        });
        const owner = await authService.resolveSession(session.sessionToken);
        if (!owner) throw new Error("样书作者未登录");
        const tenantId = owner.tenant.id,
          project = createUuidV7(),
          volume = createUuidV7();
        await sql`INSERT INTO projects(id,tenant_id,title,template_id,git_repo_path) VALUES (${project},${tenantId},'山门','xuanhuan',${project})`;
        await sql`INSERT INTO volumes(id,tenant_id,project_id,volume_number,title,chapter_range) VALUES (${volume},${tenantId},${project},1,'第一卷','[1,100001)')`;
        return {
          tenantId,
          project,
          volume,
          userId: session.userId,
          cookie: `nm.session=${session.sessionToken}; nm.csrf=fixture`,
          p: `/api/v1/projects/${project}`
        };
      },
      async relogin(book) {
        const token = /^nm\.session=([^;]+)/u.exec(book.cookie)?.[1];
        const owner = token ? await authService.resolveSession(token) : null;
        if (!token || owner?.user.id !== book.userId || owner.tenant.id !== book.tenantId)
          throw new Error("无法重新登录原样书");
        await authService.endSession(token);
        const { sessionToken, userId } = await authService.startSession({
          email: owner.user.email,
          name: "作者"
        });
        if (userId !== book.userId || sessionToken === token) throw new Error("样书重登不符");
        return { ...book, cookie: `nm.session=${sessionToken}; nm.csrf=fixture` };
      },
      async request(who, path, body, key, method = body === undefined ? "GET" : "POST", csrf = "fixture") {
        const response = await app.request(path, {
          method,
          headers: {
            Cookie: who.cookie,
            Accept: path.endsWith("/generate") ? "text/event-stream" : "application/json",
            "X-CSRF-Token": csrf,
            "Content-Type": "application/json",
            ...(key ? { "Idempotency-Key": key } : {})
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) })
        });
        const content = response.headers.get("content-type") ?? "";
        return {
          status: response.status,
          cache: response.headers.get("cache-control"),
          body: content.startsWith("text/event-stream")
            ? readSseChunks(await response.text())
            : content.startsWith("application/json")
              ? ((await response.json()) as unknown)
              : null
        };
      }
    };
  } catch (error) {
    await client.close();
    throw error;
  }
}
