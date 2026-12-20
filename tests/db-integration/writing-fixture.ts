/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：让作者通过真实登录、主会话和草稿入口委托写作，记录实际送入网关的内容。
 */

import { createUuidV7 as uuid, DirectorMessageCreateResponseSchema } from "@narrative-maestro/shared";
import {
  createDirectorService,
  createContextOrchestrator,
  createContentSafetyService,
  STATIC_TOOL_REGISTRY,
  type DirectorService,
  type WithTenantTransaction,
  type ChapterService
} from "@narrative-maestro/core";
import { z } from "zod";
import type { AppDeps } from "../../apps/api/src/app.ts";
import { directorTurnResultToResponse } from "../../apps/api/src/lib/wire/director-mapper.ts";
import { projectRecordToResource } from "../../apps/api/src/lib/wire/project-mapper.ts";
import { toChapterConflictCurrent } from "../../apps/api/src/lib/wire/chapter-mapper.ts";
import { openAuthorFixture, type AuthorFixture, type AuthorBook } from "./author-fixture.ts";
import { createFakeGateway, createFakeLease, type FakeGatewayOptions } from "./director-fakes.ts";
export const response = (value: unknown) =>
  z.object({ data: DirectorMessageCreateResponseSchema }).parse(value).data;
export const messageKey = () => "director.message.create:" + uuid();
export const validPlan = JSON.stringify({
  reply: "我会另写一版给你比较。",
  outline: "三声钟响",
  chapter_plan: "让守门人守到天明。"
});
export async function writingFixture(
  opts: FakeGatewayOptions & {
    rejectSnapshot?: () => boolean;
    extra?: (tx: WithTenantTransaction, chapter: ChapterService) => Partial<AppDeps>;
  } = {}
) {
  const inputs: string[] = [];
  let service: DirectorService | undefined;
  const f = await openAuthorFixture(undefined, undefined, (tx, chapter) => {
    const gate = createFakeGateway(tx, {
      ...opts,
      answer: (request) => {
        inputs.push(JSON.stringify(request.messages));
        if (request.taskKind !== "director_planning") throw new Error("章节主对话的计量分类错误");
        return (
          opts.answer?.(request) ??
          opts.content ??
          (request.messages[0]?.content.startsWith("只讨论")
            ? JSON.stringify({ reply: "我们可以先讨论开头。" })
            : validPlan)
        );
      }
    });
    service = createDirectorService({
      withTenantTransaction: tx,
      gateway: gate,
      writingSources: { chapterService: chapter, toChapterConflictCurrent },
      leaseService: createFakeLease(),
      contextOrchestrator: createContextOrchestrator({
        source: { loadWriterContext: () => Promise.reject(new Error("不应生成正式章节")) },
        toRuleConflictCurrent: () => ({})
      }),
      contentSafetyService: createContentSafetyService([
        { term: "示例拦截词", category: "fixture", severity: "critical" }
      ]),
      quotaPreflight: { assertAllowed: () => Promise.resolve() },
      toolRegistry: STATIC_TOOL_REGISTRY,
      toDirectorSnapshot: (turn) => {
        if (opts.rejectSnapshot?.()) throw new Error("模拟最终回执失败");
        return directorTurnResultToResponse(turn);
      },
      toProjectSnapshot: projectRecordToResource
    });
    return { directorService: service, ...opts.extra?.(tx, chapter) };
  });
  return {
    ...f,
    inputs,
    close: async () => {
      try {
        await service?.close();
      } finally {
        await f.close();
      }
    }
  };
}

export async function writingBook(f: AuthorFixture) {
  const w = await f.author(),
    chapter = uuid(),
    session = uuid();
  await f.tx(w, (db) =>
    db.conversations.insertMain({ id: uuid(), tenantId: w.tenantId, projectId: w.project })
  );
  await f.sql`insert into chapters(id,tenant_id,project_id,volume_id,title,chapter_number)
 values(${chapter},${w.tenantId},${w.project},${w.volume},'城门暗号',1)`;
  const c = "/api/v1/chapters/" + chapter;
  const path = w.p + "/director/messages";
  const input = (
    action = "draft",
    content = "帮我写第一章",
    revision = 1,
    extra: Record<string, unknown> = {}
  ) => ({
    client_message_id: uuid(),
    response_mode: "sync",
    content,
    workspace: {
      kind: "chapter",
      chapter_id: chapter,
      chapter_revision: 1,
      base_git_ref: null,
      draft_revision: revision,
      action,
      ...extra
    }
  });
  const send = (body: unknown = input(), key = messageKey()) => f.request(w, path, body, key);
  const edit = (text: string, revision = 1) =>
    f.request(
      w,
      c + "/draft",
      {
        chapter_revision: 1,
        base_git_ref: null,
        draft_revision: revision,
        draft_content_temp: text,
        draft_session_id: session,
        client_updated_at: new Date().toISOString()
      },
      undefined,
      "PATCH"
    );
  const tasks = (as: AuthorBook = w) =>
    f.appSql.begin(async (tx) => {
      await tx`select set_config('app.tenant_id',${as.tenantId},true),set_config('app.user_id',${as.userId},true)`;
      return tx<
        {
          id: string;
          writer_task_id: string;
          action: string;
          status: string;
          basis: unknown;
          chapter_id: string;
          reply_id: string;
          generation: number;
          failure_code: string | null;
          lease_expires_at: string | null;
          result_text: string | null;
          plan: unknown;
        }[]
      >`select id,writer_task_id,reply_id,action,status,basis,plan,chapter_id,lease_expires_at,result_text,generation,failure_code from director_writings where project_id=${w.project}`;
    });
  const messages = () =>
    f.tx(w, async (tx) => {
      const main = await tx.conversations.findMainByProject(w.project);
      if (!main) throw new Error("样书会话缺失");
      return (await tx.conversations.listMessages(w.project, main.id, { limit: 100 })).items;
    });
  return { w, c, path, chapter, session, edit, input, send, tasks, messages };
}

export async function registerBookVersion(
  f: AuthorFixture,
  book: Awaited<ReturnType<typeof writingBook>>,
  text: string,
  ref = "c".repeat(40)
): Promise<{ id: string; ref: string; revision: number }> {
  const { w, chapter } = book,
    id = uuid();
  const [row] = await f.sql<
    { revision: number }[]
  >`update chapters set status='APPROVED',git_ref=${ref},revision=revision+1 where id=${chapter} returning revision`;
  if (!row) throw new Error("找不到样书章节");
  await f.sql`insert into chapter_versions(id,tenant_id,project_id,chapter_id,git_ref,source,created_by_user_id)
   values(${id},${w.tenantId},${w.project},${chapter},${ref},'author',${w.userId})`;
  f.files.set(w.project + ":chapters/v01/ch001.md:" + ref, text);
  return { id, ref, revision: row.revision };
}
