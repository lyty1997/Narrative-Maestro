/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在本轮核验过的空库建立两组作者与三部虚构样书，用实际业务角色回读隔离结果。
 */
import { createHash, randomBytes } from "node:crypto";
import postgres from "postgres";
import { createUuidV7 } from "@narrative-maestro/shared";
import { createGiteaClient } from "../../packages/core/src/adapters/gitea/client.ts";
import { runTestMigration } from "../lib/test-database-target.ts";
import { actors, sample, verifyDataset, type Actor, type Dataset } from "./fixture.ts";
import { guard, resources } from "./lab.ts";

export function newDataset(run: string) {
  const book = (key: Actor | "second") => ({
    ...sample(run, key),
    project: createUuidV7(),
    chapter: createUuidV7()
  });
  const author = (key: Actor) => ({
    account: createUuidV7(),
    tenant: createUuidV7(),
    email: "nm-" + key + "-" + run + "@example.invalid",
    workspace: "nm-" + key + "-" + run,
    book: book(key)
  });
  return verifyDataset({ run }, { a: author("a"), b: author("b"), second: book("second") });
}

export async function seedAuthors(
  sql: postgres.Sql,
  expected: Parameters<typeof runTestMigration>[1],
  run: string,
  port: number
) {
  const { database, appRole, systemRole } = resources(run);
  guard(expected.database === database && expected.marker === "narrative-maestro-test:" + run);
  const data = newDataset(run);
  const activation = { a: randomBytes(16).toString("base64url"), b: randomBytes(16).toString("base64url") };
  const app = randomBytes(32).toString("hex");
  const system = randomBytes(32).toString("hex");
  await runTestMigration(sql, expected, async (tx) => {
    const [row] = await tx`SELECT NOT EXISTS(SELECT FROM users) AND NOT EXISTS(SELECT FROM tenants)
      AND NOT EXISTS(SELECT FROM projects) AND NOT EXISTS(SELECT FROM sessions) AS empty`;
    guard(row?.["empty"] === true);
    // 角色名来自已校验的运行号，两个随机密码仅传给对应的数据库连接池。
    for (const [name, password] of [
      [appRole, app],
      [systemRole, system]
    ] as const) {
      await tx.unsafe("ALTER ROLE " + name + " LOGIN PASSWORD '" + password + "'");
    }
    for (const k of actors) {
      const user = data[k];
      await tx`INSERT INTO users(id,name,email) VALUES (${user.account},${user.workspace},${user.email})`;
      await tx`INSERT INTO tenants(id,name,owner_user_id) VALUES (${user.tenant},${user.workspace},${user.account})`;
      await tx`INSERT INTO tenant_members(tenant_id,user_id,role) VALUES (${user.tenant},${user.account},'owner')`;
      // 使用部署者的正式激活入口。只准备原站凭据，作者本人仍须从空浏览器登录并发码。
      const proof = createHash("sha256").update(activation[k], "ascii").digest("hex");
      const [issued] =
        await tx`SELECT public.issue_origin_invite(${user.email},${proof},${user.account},${user.tenant}) AS issued`;
      guard(issued?.["issued"] === true);
      for (const book of k === "a" ? [user.book, data.second] : [user.book]) {
        const volume = createUuidV7();
        await tx`INSERT INTO projects(id,tenant_id,title,template_id,git_repo_path)
          VALUES (${book.project},${user.tenant},${book.title},'xuanhuan',${"repos/" + book.project})`;
        await tx`INSERT INTO volumes(id,tenant_id,project_id,volume_number,title,chapter_range)
          VALUES (${volume},${user.tenant},${book.project},1,'第一卷','[1,10)')`;
        await tx`INSERT INTO chapters(id,tenant_id,project_id,volume_id,chapter_number,title,draft_content_temp,draft_session_id,draft_updated_at,draft_revision)
          VALUES (${book.chapter},${user.tenant},${book.project},${volume},1,'航海日志',${book.draft},${createUuidV7()},now(),${book.revision})`;
      }
    }
  });
  const url = (role: string, password: string) =>
    "postgres://" + role + ":" + password + "@127.0.0.1:" + String(port) + "/" + database;
  const appUrl = url(appRole, app);
  const db = postgres(appUrl, { max: 1, connect_timeout: 5, onnotice: () => undefined });
  try {
    for (const key of actors) {
      const user = data[key];
      await db.begin(async (tx) => {
        await tx`SELECT set_config('app.tenant_id',${user.tenant},true), set_config('app.user_id',${user.account},true)`;
        // 故意不写租户过滤。漏掉 RLS 时异租户同名书会混入。
        const rows =
          await tx`SELECT p.id,p.title,c.id AS chapter,c.draft_content_temp AS draft,c.draft_revision AS revision
          FROM projects p JOIN chapters c ON p.id=c.project_id`;
        const allowed = key === "a" ? [user.book, data.second] : [user.book];
        guard(
          rows.length === allowed.length &&
            allowed.every((b) =>
              rows.some(
                (r) =>
                  r["id"] === b.project &&
                  r["chapter"] === b.chapter &&
                  r["title"] === b.title &&
                  r["draft"] === b.draft &&
                  Number(r["revision"]) === b.revision
              )
            )
        );
      });
    }
  } finally {
    await db.end({ timeout: 2 });
  }
  return { data, activation, appUrl, systemUrl: url(systemRole, system) };
}

export async function seedRepositories(run: string, data: Dataset, port: number, token: string) {
  const org = resources(run).org;
  const baseUrl = "http://127.0.0.1:" + String(port);
  const headers = { Authorization: "token " + token, "Content-Type": "application/json" };
  const request = async (path: string, body?: object) => {
    const res = await fetch(baseUrl + "/api/v1/" + path, {
      headers,
      redirect: "error",
      signal: AbortSignal.timeout(15000),
      ...(body ? { method: "POST", body: JSON.stringify(body) } : {})
    });
    try {
      guard(res.status === (body ? 201 : 200));
      return (await res.json()) as Record<string, unknown>;
    } finally {
      await res.body?.cancel().catch(() => undefined);
    }
  };
  await request("orgs", { username: org, visibility: "private" });
  const owner = await request("orgs/" + org);
  guard(owner["username"] === org && owner["visibility"] === "private");
  const git = createGiteaClient({ org, baseUrl, token });
  for (const { project } of [data.a.book, data.b.book, data.second]) {
    await git.createRepo({ gitRepoPath: "repos/" + project });
    const repo = await request("repos/" + org + "/" + project);
    guard(repo["full_name"] === org + "/" + project && repo["private"] === true && repo["empty"] === false);
  }
  return { org, baseUrl, token };
}
