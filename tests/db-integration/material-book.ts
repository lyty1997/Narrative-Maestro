/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：用同一位作者的三类材料核对主动留稿、阶段稿和过期清理。
 */

import { expect } from "vitest";
import { z } from "zod";
import { createUuidV7 as uuid } from "@narrative-maestro/shared";
import type { AuthorFixture } from "./author-fixture.ts";
export const originalText = "门🔑后  \r\n留白。 \n";
export const manualKey = () => "material.version.create:" + uuid();
export const idOf = (value: unknown) => z.object({ data: z.object({ id: z.guid() }) }).parse(value).data.id;
export const listing = (value: unknown) =>
  z
    .object({
      data: z.array(
        z.object({
          id: z.guid(),
          operation: z.string(),
          snapshot_id: z.guid().optional(),
          created_at: z.string()
        })
      ),
      page: z.object({ next_cursor: z.string().nullable() })
    })
    .parse(value);
export const kinds = ["manuscript", "outline", "chapter_plan"] as const;
export type Kind = (typeof kinds)[number];
export async function materialBook(f: AuthorFixture) {
  const w = await f.author();
  const chapter = uuid(),
    session = uuid();
  await f.sql`insert into chapters(id,tenant_id,project_id,volume_id,title,chapter_number,status)
 values(${chapter},${w.tenantId},${w.project},${w.volume},'渡口',1,'APPROVED')`;
  const outline = await f.request(
    w,
    w.p + "/outlines",
    { node_type: "chapter", title: "渡口", body: originalText, metadata: { old: ["留白", 0] } },
    "outline.create:" + uuid()
  );
  const plan = await f.request(
    w,
    w.p + "/rules",
    {
      volume_id: w.volume,
      chapter_number: 1,
      detailed_outline: originalText,
      writing_constraints: { pov: "first" },
      hook_design: {
        ending_hook: "暗号",
        author_intents: [{ id: w.volume, kind: "suspense", summary: "留白" }]
      }
    },
    "rule.create:" + uuid()
  );
  expect([outline.status, plan.status]).toEqual([201, 201]);
  const ids = { manuscript: chapter, outline: idOf(outline.body), chapter_plan: idOf(plan.body) };
  const chapterPath = "/api/v1/chapters/" + chapter;
  const path = (kind: Kind) => w.p + "/materials/" + kind + "/" + ids[kind] + "/versions";
  const get = (kind: Kind, suffix = "") => f.request(w, path(kind) + suffix);
  const keep = (kind: Kind, revision: number, key = manualKey(), name?: string) =>
    f.request(
      w,
      path(kind),
      kind === "manuscript"
        ? { draft_revision: revision, chapter_revision: 1, git_ref: null, name }
        : { revision, name },
      key
    );
  const patch = (p: string, body: unknown) => f.request(w, p, body, undefined, "PATCH");
  const write = (kind: Kind, revision: number, text: string, draftSession = session) => {
    if (kind === "manuscript")
      return patch(chapterPath + "/draft", {
        draft_revision: revision,
        chapter_revision: 1,
        base_git_ref: null,
        draft_content_temp: text,
        draft_session_id: draftSession,
        client_updated_at: new Date().toISOString()
      });
    if (kind === "outline") return patch("/api/v1/outlines/" + ids.outline, { revision, body: text });
    return patch("/api/v1/rules/" + ids.chapter_plan, { revision, detailed_outline: text });
  };
  return { w, ids, path, get, keep, write, session, chapterPath };
}
