/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在同一登录下准备近名样书，复用网页确认和原稿范围。
 */

import { expect } from "vitest";
import { z } from "zod";
import { createUuidV7 as uuid, CliGrantSchema } from "@narrative-maestro/shared";
import type { CliFixture, CliAuthor } from "./cli-fixture.ts";
import { grantKey, type Entry } from "./cli-session-fixture.ts";

export async function twin(f: CliFixture, a: CliAuthor): Promise<CliAuthor> {
  const project = uuid(),
    volume = uuid(),
    chapter = uuid();
  await f.admin`INSERT INTO projects(id,tenant_id,title,template_id,git_repo_path) VALUES(${project},${a.tenantId},'同名书·续','xuanhuan',${project})`;
  await f.admin`INSERT INTO volumes(id,tenant_id,project_id,volume_number,title,chapter_range) VALUES (${volume},${a.tenantId},${project},1,'第一卷','[1,10)')`;
  await f.admin`INSERT INTO chapters(id,tenant_id,project_id,volume_id,chapter_number,title,draft_content_temp,draft_session_id,draft_updated_at,draft_revision)
   VALUES(${chapter},${a.tenantId},${project},${volume},1,'回声','样书乙的原稿',${uuid()},now(),2)`;
  return { ...a, project, chapter, grants: "/api/v1/projects/" + project + "/cli-grants" };
}
export async function approve(f: CliFixture, a: CliAuthor, p: Entry, chat = false) {
  const result = await f.web(
    a,
    a.grants,
    {
      ...p.grant,
      chapter_id: a.chapter,
      materials: [{ kind: "draft", id: a.chapter, revision: 2 }],
      allow: ["draft", "discussion", "review_note"],
      director_chat: chat
    },
    grantKey()
  );
  expect(result.status).toBe(201);
  return z.object({ data: CliGrantSchema }).parse(result.body).data;
}
