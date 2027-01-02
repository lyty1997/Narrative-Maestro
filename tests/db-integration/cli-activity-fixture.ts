/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：从隔离登录申请两类授权，在专用测试库内平移授权时间，保持机器时钟不变。
 */

import { originKey } from "./origin-session-fixture.ts";
import { z } from "zod";
import { expect } from "vitest";
import {
  createUuidV7 as uuid,
  CliGrantSchema,
  CliCatalogGrantSchema,
  CLI_GRANT_ACTIVITY_PATH as path,
  type CliGrantActivity
} from "@narrative-maestro/shared";
import { legacyCatalog } from "./cli-legacy-catalog.ts";
import { pairing, type CliAuthor, type CliFixture } from "./cli-fixture.ts";
export const key = () => "cli.grant.activity:" + uuid();
export const invalid = { status: 401, body: { error_code: "cli.grant_invalid" } };

export async function issue(
  f: CliFixture,
  a: CliAuthor,
  scope: "project" | "catalog" = "project",
  project = a.project
) {
  const p = pairing();
  const single = scope === "project",
    original = single && project === a.project;
  const grants = single ? "/api/v1/projects/" + project + "/cli-grants" : "/api/v1/cli-catalog-grants";
  const res = single
    ? await f.web(
        a,
        grants,
        {
          pair_code: p.code,
          question: "请看看这一章",
          allow: ["discussion"],
          materials: original ? [{ kind: "draft", id: a.chapter, revision: 2 }] : [],
          ...(original ? { chapter_id: a.chapter, director_chat: true } : {})
        },
        "cli.grant.create:" + uuid()
      )
    : await legacyCatalog(
        f,
        a,
        { pair_code: p.code, project_ids: [project] },
        "cli.catalog.authorize:" + uuid()
      );
  expect(res.status).toBe(201);
  const grant = z.object({ data: z.union([CliGrantSchema, CliCatalogGrantSchema]) }).parse(res.body).data;
  const id = grant.grant_id;
  const target: CliGrantActivity = single
    ? { scope: "project", grant_id: id, project_id: project }
    : { scope: "catalog", grant_id: id };
  const table = f.admin(single ? "cli_grants" : "cli_catalog_grants");
  return {
    ...p,
    id,
    grants,
    target,
    grant,
    touch: (k = key(), author = a) => f.web(author, path, target, k),
    revoke: () =>
      f.web(
        a,
        grants + "/" + id + "/revoke",
        {},
        (single ? "cli.grant.revoke:" : "cli.catalog.revoke:") + uuid()
      ),
    shift: async (minutes: number) => {
      await f.admin`UPDATE ${table} SET created_at=created_at-${minutes}*interval '1 minute',
      last_author_activity_at=last_author_activity_at-${minutes}*interval '1 minute',
      expires_at=expires_at-${minutes}*interval '1 minute' WHERE id=${id}`;
    },
    state: async () => {
      const [row] =
        await f.admin`SELECT created_at::text AS issued,last_author_activity_at::text AS last,expires_at::text AS deadline,
      expires_at=last_author_activity_at+interval '60 minutes' AS full,expires_at>clock_timestamp() AS live,
      revoked_at IS NOT NULL AS revoked FROM ${table} WHERE id=${id}`;
      return z
        .object({
          issued: z.string(),
          last: z.string(),
          deadline: z.string(),
          full: z.boolean(),
          live: z.boolean(),
          revoked: z.boolean()
        })
        .parse(row);
    }
  };
}
export async function book(f: CliFixture) {
  const a = await f.author();
  await f.admin`INSERT INTO conversations(id,tenant_id,project_id) VALUES(${uuid()},${a.tenantId},${a.project})`;
  return a;
}
export async function anotherLogin(f: CliFixture, a: CliAuthor) {
  const token = uuid();
  await f.admin`INSERT INTO sessions(session_token,user_id,expires) VALUES(${originKey(token)},${a.userId},clock_timestamp()+interval '12 hours')`;
  return { ...a, token, cookie: "nm.session=" + token + "; nm.csrf=fixture" };
}
export function updated(value: boolean) {
  return { status: 200, cache: "no-store", body: { data: { updated: value } } };
}
