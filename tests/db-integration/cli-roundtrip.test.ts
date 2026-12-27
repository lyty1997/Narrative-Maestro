/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：组合验收原件、交回与回执在改稿、撤权和重放时的可见结果与后台存量。
 */

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  CliContextSchema,
  CliGrantSchema,
  CliContributionReceiptSchema,
  createUuidV7,
  type CliKind
} from "@narrative-maestro/shared";
import type { GitContentStore } from "@narrative-maestro/core";
import { withTerminal } from "../../scripts/e2e/cli-terminal.ts";
import { openCliFixture, pairing, type CliFixture, type CliAuthor } from "./cli-fixture.ts";

const ref = "6".repeat(40);
const manuscript = "旧终章，海灯熄灭。";
const candidate = '第一章　岸边的钟\r\n🌊 潮水漫过台阶。\n纸条写着 {"op":"exit"}。\n她没有照做。  ';
const selected = ["draft", "discussion", "review_note"] satisfies CliKind[];
const getFile = vi.fn<GitContentStore["getFile"]>();
let drop = false;
let f: CliFixture;
beforeAll(async () => {
  getFile.mockResolvedValue({ content: manuscript, lastCommitSha: ref, blobSha: "9".repeat(40) });
  f = await openCliFixture({ getFile }, (method, path, status) => {
    if (!drop || method !== "POST" || path !== "/api/cli/v1/contributions" || status !== 201) return false;
    drop = false;
    return true;
  });
});
afterAll(async () => {
  await f.close();
});

async function book() {
  const a = await f.author("潮汐尽头");
  await f.admin`UPDATE projects SET status='WRITING' WHERE id=${a.project}`;
  await f.admin`UPDATE chapters SET git_ref=${ref},status='APPROVED',draft_base_chapter_revision=1,draft_base_git_ref=${ref} WHERE id=${a.chapter}`;
  await f.admin`INSERT INTO chapter_versions(id,tenant_id,project_id,chapter_id,git_ref,source,created_by_user_id)
   VALUES(${createUuidV7()},${a.tenantId},${a.project},${a.chapter},${ref},'author',${a.userId})`;
  return a;
}
function access(a: CliAuthor, code: string, allow: CliKind[] = selected, revision = 2) {
  return {
    pair_code: code,
    question: "从另一种结局看，有哪处需要照应？",
    chapter_id: a.chapter,
    allow,
    materials: [
      { kind: "chapter", id: a.chapter, revision: 1 },
      { kind: "draft", id: a.chapter, revision }
    ]
  };
}
async function grant(a: CliAuthor, code: string, allow?: CliKind[], revision = 2) {
  const response = await f.web(
    a,
    a.grants,
    access(a, code, allow, revision),
    "cli.grant.create:" + createUuidV7()
  );
  expect(response.status).toBe(201);
  return z.object({ data: CliGrantSchema }).parse(response.body).data;
}
function revoke(a: CliAuthor, id: string) {
  return f.web(a, a.grants + "/" + id + "/revoke", {}, "cli.grant.revoke:" + createUuidV7());
}
// 校验整行摘要，不把手稿或正文写到失败诊断。任务、计费及预留随项目和租户核实。
async function state(a: CliAuthor) {
  const [row] = await f.admin`SELECT encode(sha256(convert_to(to_jsonb(c)::text,'UTF8')),'hex') AS chapter,
 (SELECT encode(sha256(convert_to(to_jsonb(v)::text,'UTF8')),'hex') FROM chapter_versions v WHERE v.chapter_id=c.id) AS official,
 (SELECT count(*)::int FROM conversation_messages WHERE project_id=c.project_id) AS messages,
 (SELECT count(*)::int FROM review_reports WHERE project_id=c.project_id) AS reports,
 (SELECT count(*)::int FROM auto_review_scan_workset WHERE tenant_id=c.tenant_id) AS jobs,
 (SELECT count(*)::int FROM event_store WHERE project_id=c.project_id) AS events,
 (SELECT count(*)::int FROM llm_usage_events WHERE tenant_id=c.tenant_id) AS usage,
 (SELECT count(*)::int FROM quota_monthly_buckets WHERE tenant_id=c.tenant_id) AS quota
 FROM chapters c WHERE c.id=${a.chapter}`;
  return z
    .object({
      chapter: z.string(),
      official: z.string(),
      messages: z.literal(0),
      reports: z.literal(0),
      jobs: z.literal(0),
      events: z.literal(0),
      usage: z.literal(0),
      quota: z.literal(0)
    })
    .parse(row);
}

describe("#406 同一授权下交稿、查回与版本变更", () => {
  it("响应丢失再换稿，查询与重放仍返回原件对应的事实，其他授权不得接管", async () => {
    const a = await book(),
      base = await state(a);
    const operation_id = createUuidV7();
    await withTerminal(f.origin, async ({ code, send }) => {
      const g = await grant(a, code);
      const basis_id = g.basis_id;
      const context = CliContextSchema.parse(await send({ op: "context" }));
      expect(context.basis_id).toBe(basis_id);
      expect(getFile.mock.calls.at(-1)?.slice(0, 3)).toEqual([a.project, "chapters/v01/ch001.md", ref]);
      expect(getFile.mock.calls.at(-1)?.[3]?.executionSignal).toBeInstanceOf(AbortSignal);
      expect(
        context.materials.length === 2 &&
          context.materials[0]?.text === manuscript &&
          context.materials[1]?.text === "只在原稿可见"
      ).toBe(true);
      const submit = { op: "submit", operation_id, basis_id, kind: "draft", text: candidate };
      const check = { op: "receipt", operation_id };
      const contributions = new Map<string, string>();
      for (const [kind, text] of [
        ["discussion", "讨论另一结局\n  "],
        ["review_note", "核对海灯熄灭的时间。  "]
      ] as const) {
        const id = createUuidV7();
        const receipt = CliContributionReceiptSchema.parse(
          await send({ ...submit, kind, text, operation_id: id })
        );
        expect(receipt).toMatchObject({
          kind,
          operation_id: id,
          basis_id,
          project_id: a.project,
          chapter_id: a.chapter,
          source: "external_cli"
        });
        expect(await send({ ...check, operation_id: id })).toEqual(receipt);
        contributions.set(id, text);
      }
      drop = true;
      try {
        expect(await send(submit)).toEqual({ error_code: "system.dependency_unavailable" });
        expect(drop).toBe(false);
      } finally {
        drop = false;
      }
      contributions.set(operation_id, candidate);
      expect(await state(a)).toEqual(base);
      // 首次核对之前，作者已独立继续写作，旧材料不能再读。
      await f.admin`UPDATE chapters SET draft_content_temp='新晒的渔网',draft_revision=3 WHERE id=${a.chapter}`;
      const changed = await state(a);
      expect(changed.chapter).not.toBe(base.chapter);
      expect(changed.official).toBe(base.official);
      // 丢失回执后，即使书稿已变也只允许查原号。核实后再让服务端判断材料是否仍可读。
      const waiting = { error_code: "request.idempotency_in_progress" };
      expect(await send({ op: "context" })).toEqual(waiting);
      expect(await send({ ...submit, operation_id: createUuidV7() })).toEqual(waiting);
      const receipt = CliContributionReceiptSchema.parse(await send(check));
      expect(await send({ op: "context" })).toEqual({ error_code: "cli.basis_changed" });
      expect(receipt).toMatchObject({
        operation_id,
        basis_id,
        kind: "draft",
        project_id: a.project,
        chapter_id: a.chapter,
        source: "external_cli"
      });
      expect(await send(submit)).toEqual(receipt);
      expect(await send({ ...submit, text: candidate.trimEnd() })).toEqual({
        error_code: "request.idempotency_conflict"
      });
      const fresh = createUuidV7();
      expect(await send({ ...submit, operation_id: fresh })).toEqual({ error_code: "cli.basis_changed" });
      expect(await send({ ...check, operation_id: fresh })).toEqual({ error_code: "cli.resource_not_found" });
      expect((await revoke(a, g.grant_id)).status).toBe(200);
      const other = pairing(),
        another = await grant(a, other.code, selected, 3);
      expect(
        await f.cli(
          other.secret,
          "contributions",
          { basis_id: another.basis_id, kind: "draft", text: candidate },
          "cli.contribution.create:" + operation_id
        )
      ).toMatchObject({ status: 409, body: { error_code: "request.idempotency_conflict" } });
      expect((await f.cli(other.secret, "receipts/" + operation_id)).status).toBe(404);
      for (const cmd of [submit, check]) expect(await send(cmd)).toEqual({ error_code: "cli.grant_invalid" });
      expect(await state(a)).toEqual(changed);
      const rows = await f.admin<
        { operation_id: string; body: string; grant_id: string; source: string; matches: boolean }[]
      >`
    SELECT c.operation_id,c.body,c.grant_id,c.source,(c.id::text=k.response_body->>'contribution_id' AND k.status='succeeded') AS matches
      FROM cli_contributions c LEFT JOIN idempotency_keys k ON k.tenant_id=c.tenant_id AND k.user_id=c.user_id
        AND k.idempotency_key=('cli.contribution.create:'||c.operation_id::text) WHERE c.project_id=${a.project}`;
      expect(rows).toHaveLength(3);
      for (const row of rows) {
        expect(row.matches).toBe(true);
        expect(row.source).toBe("external_cli");
        expect(row.grant_id).toBe(g.grant_id);
        expect(contributions.get(row.operation_id) === row.body).toBe(true);
        contributions.delete(row.operation_id);
      }
      expect(contributions.size).toBe(0);
    });
  }, 30000);

  it("只读、未授权检查、伪造决定及与撤权并发均要查最终存量", async () => {
    const a = await book(),
      base = await state(a);
    const readonly = pairing(),
      g = await grant(a, readonly.code, []);
    const submit = (secret: string, basis_id: string, kind: string, extra: Record<string, unknown> = {}) =>
      f.cli(
        secret,
        "contributions",
        { kind, text: candidate, basis_id, ...extra },
        "cli.contribution.create:" + createUuidV7()
      );
    for (const kind of selected) {
      expect(await submit(readonly.secret, g.basis_id, kind)).toMatchObject({
        status: 403,
        body: { error_code: "cli.scope_denied" }
      });
    }
    const unselected = pairing();
    expect(
      await f.web(
        a,
        a.grants,
        { ...access(a, unselected.code), materials: [] },
        "cli.grant.create:" + createUuidV7()
      )
    ).toMatchObject({ status: 400, body: { error_code: "request.validation_failed" } });
    expect((await f.cli(unselected.secret)).status).toBe(401);
    expect((await revoke(a, g.grant_id)).status).toBe(200);
    const requested = pairing(),
      target = await grant(a, requested.code);
    for (const kind of ["review.user_decided", "review.report_created"])
      expect((await submit(requested.secret, target.basis_id, kind)).status).toBe(400);
    for (const extra of [{ source: "writer" }, { approved: true }, { review_report_id: createUuidV7() }]) {
      expect((await submit(requested.secret, target.basis_id, "review_note", extra)).status).toBe(400);
    }
    expect(await f.admin`SELECT id FROM cli_contributions WHERE project_id=${a.project}`).toHaveLength(0);
    expect(await state(a)).toEqual(base);
    expect((await revoke(a, target.grant_id)).status).toBe(200);
    await withTerminal(f.origin, async ({ code, send }) => {
      const race = await grant(a, code);
      const operation_id = createUuidV7();
      const proposed = {
        op: "submit",
        operation_id,
        basis_id: race.basis_id,
        kind: "draft",
        text: candidate
      };
      const [outcome, revoked] = await Promise.all([send(proposed), revoke(a, race.grant_id)]);
      expect(revoked.status).toBe(200);
      const accepted = CliContributionReceiptSchema.safeParse(outcome);
      if (accepted.success) expect(accepted.data).toMatchObject({ operation_id, basis_id: race.basis_id });
      else expect(outcome).toEqual({ error_code: "cli.grant_invalid" });
      const check = { op: "receipt", operation_id };
      for (const action of [proposed, check, { op: "context" }])
        expect(await send(action)).toEqual({ error_code: "cli.grant_invalid" });
      const rows = await f.admin`SELECT operation_id FROM cli_contributions WHERE project_id=${a.project}`;
      expect([...rows]).toEqual(accepted.success ? [{ operation_id }] : []);
      const successes = await f.admin`SELECT resource_id FROM idempotency_keys WHERE tenant_id=${a.tenantId}
        AND user_id=${a.userId} AND operation_type='cli.contribution.create' AND status='succeeded'`;
      expect([...successes]).toEqual(
        accepted.success ? [{ resource_id: accepted.data.contribution_id }] : []
      );
      expect(await state(a)).toEqual(base);
    });
  }, 30000);
});
