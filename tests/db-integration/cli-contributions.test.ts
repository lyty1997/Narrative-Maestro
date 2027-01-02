/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：核对外部提交、原授权的幂等原子性、竞争裁决与业务零副作用。
 */

import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  CliContributionReceiptSchema,
  CliContributionDetailSchema,
  CliGrantSchema,
  createUuidV7,
  type CliKind
} from "@narrative-maestro/shared";
import { openCliFixture, pairing, type CliAuthor, type CliFixture } from "./cli-fixture.ts";
import { roles } from "./test-roles.ts";
import { withTerminal } from "../../scripts/e2e/cli-terminal.ts";

let f: CliFixture;
let intercept: ((method: string, path: string, status: number) => boolean) | undefined;
beforeAll(async () => {
  f = await openCliFixture(undefined, (...args) => intercept?.(...args) ?? false);
});
afterAll(async () => {
  await f.close();
});
const kinds: CliKind[] = ["discussion", "draft", "review_note"];
const path = "contributions";
function key(id = createUuidV7()) {
  return "cli.contribution.create:" + id;
}
const text = "🌒\r\n第一行\n  留下两格  ";
async function pair(a: CliAuthor, allow: CliKind[] = kinds, withChapter = true, p = pairing(), revision = 2) {
  const created = await f.web(
    a,
    a.grants,
    {
      pair_code: p.code,
      question: "请试写一段。",
      allow,
      materials: withChapter ? [{ kind: "draft", id: a.chapter, revision }] : [],
      ...(withChapter ? { chapter_id: a.chapter } : {})
    },
    "cli.grant.create:" + createUuidV7()
  );
  expect(created.status).toBe(201);
  const { data } = z.object({ data: CliGrantSchema }).parse(created.body);
  return {
    ...p,
    ...data,
    body: { basis_id: data.basis_id, kind: "draft", text },
    revoke: () =>
      f.web(a, a.grants + "/" + data.grant_id + "/revoke", {}, "cli.grant.revoke:" + createUuidV7())
  };
}
async function untouched(a: CliAuthor) {
  const [c] = await f.admin`SELECT revision,draft_revision,draft_content_temp,git_ref,status,
   (SELECT count(*)::int FROM chapter_versions WHERE project_id=${a.project}) AS versions,
   (SELECT count(*)::int FROM llm_usage_events WHERE tenant_id=${a.tenantId}) AS usage,
   (SELECT count(*)::int FROM quota_monthly_buckets WHERE tenant_id=${a.tenantId}) AS buckets,
   (SELECT count(*)::int FROM review_reports WHERE project_id=${a.project}) AS reports,
   (SELECT count(*)::int FROM event_store WHERE project_id=${a.project} AND kind<>'content_safety.blocked') AS other_events
   FROM chapters WHERE id=${a.chapter}`;
  expect(c).toEqual({
    revision: 1,
    draft_revision: 2,
    draft_content_temp: "只在原稿可见",
    git_ref: null,
    status: "BACKLOG",
    versions: 0,
    usage: 0,
    buckets: 0,
    reports: 0,
    other_events: 0
  });
}
async function expireWhileWaiting(grantId: string, start: () => ReturnType<CliFixture["cli"]>) {
  await f.admin`UPDATE cli_grants SET expires_at=clock_timestamp()+interval '2 seconds' WHERE id=${grantId}`;
  let pending: ReturnType<CliFixture["cli"]> | undefined;
  await f.admin.begin(async (tx) => {
    await tx`LOCK TABLE cli_contributions IN ACCESS EXCLUSIVE MODE`;
    pending = start();
    for (let trial = 0; trial < 140; trial++) {
      const [row] =
        await tx`SELECT EXISTS(SELECT FROM pg_stat_activity WHERE datname=current_database() AND pg_backend_pid()=ANY(pg_blocking_pids(pid))) AS waiting`;
      if (row?.["waiting"] === true) {
        await tx`SELECT pg_sleep_until(expires_at+interval '5 milliseconds') FROM cli_grants WHERE id=${grantId}`;
        return;
      }
      await tx`SELECT pg_stat_clear_snapshot(),pg_sleep(0.01)`;
    }
    throw new Error("未观测到请求被锁阻塞");
  });
  if (!pending) throw new Error("未发出请求");
  return pending;
}
describe("#406 外部助手交回与回执", () => {
  it("#523 旧摘要与响应原样保留，三类交稿按原记录署名，重放与撤权不补签", async () => {
    const a = await f.author();
    const p = await pair(a);
    const root = "/api/v1/projects/" + a.project + "/cli-contributions";
    const list = z.object({ data: z.array(CliContributionReceiptSchema) });
    const detail = z.object({ data: CliContributionDetailSchema });
    const received = [];
    for (const kind of kinds) {
      const input = { basis_id: p.basis_id, kind, text };
      for (const executor of [
        undefined,
        "antigravity",
        "codex",
        "codex_subagent",
        "claude_code",
        "external_agent"
      ]) {
        const op = createUuidV7();
        const declaration = executor === undefined ? {} : { executor };
        const submit = (extra: object) => f.cli(p.secret, path, { ...input, ...extra }, key(op));
        if (executor === undefined) {
          for (const invalid of [null, "unknown", "Codex", ""]) {
            expect(await submit({ executor: invalid })).toMatchObject({
              status: 400,
              body: { error_code: "request.validation_failed" }
            });
          }
        }
        const accepted = await submit(declaration);
        expect(accepted.status, kind + " " + (executor ?? "legacy")).toBe(201);
        const receipt = z.object({ data: CliContributionReceiptSchema }).parse(accepted.body).data;
        expect(receipt).toEqual({
          operation_id: op,
          contribution_id: receipt.contribution_id,
          project_id: a.project,
          chapter_id: a.chapter,
          basis_id: p.basis_id,
          kind,
          source: "external_cli",
          created_at: receipt.created_at,
          ...declaration
        });
        expect(Object.hasOwn(receipt, "executor")).toBe(executor !== undefined);
        received.push(receipt);
        // 直接按旧版规范计算，避免实现和测试一起增加默认字段却无法重放旧键。
        const canonical = JSON.stringify({
          basisId: p.basis_id,
          ...declaration,
          grantId: p.grant_id,
          kind,
          text
        });
        const digest = createHash("sha256")
          .update("cli.contribution.create\u0000")
          .update(canonical)
          .digest("hex");
        const stored = await f.admin`SELECT request_hash, response_body FROM idempotency_keys
          WHERE tenant_id=${a.tenantId} AND user_id=${a.userId} AND idempotency_key=${key(op)}`;
        expect(stored).toEqual([{ request_hash: digest, response_body: receipt }]);
        expect(await submit(declaration)).toMatchObject({ status: 201, body: { data: receipt } });
        expect(await f.cli(p.secret, "receipts/" + op)).toMatchObject({
          status: 200,
          body: { data: receipt }
        });
        const changed = { executor: executor === "codex" ? "external_agent" : "codex" };
        for (const delta of executor === undefined ? [changed] : [changed, {}]) {
          expect(await submit(delta)).toMatchObject({
            status: 409,
            body: { error_code: "request.idempotency_conflict" }
          });
        }
      }
    }
    expect((await p.revoke()).status).toBe(200);
    const page = list.parse((await f.web(a, root)).body);
    expect(page.data).toEqual(received.toReversed());
    for (const receipt of received) {
      const { operation_id, contribution_id, kind, executor } = receipt;
      expect((await f.cli(p.secret, "receipts/" + operation_id)).status).toBe(401);
      expect((await f.cli(p.secret, path, { ...p.body, kind, executor }, key(operation_id))).status).toBe(
        401
      );
      const view = detail.parse((await f.web(a, root + "/" + contribution_id)).body).data;
      expect(view).toEqual({
        ...receipt,
        question: "请试写一段。",
        text,
        materials: [{ kind: "draft", id: a.chapter, revision: 2 }],
        stale: false
      });
    }
    await untouched(a);
  }, 30000);

  it("#523 前台新进程交回的声明原样进入原号回执与作者网页", async () => {
    const a = await f.author();
    await withTerminal(f.origin, async ({ code, send }) => {
      const p = await pair(a, kinds, true, { code, secret: "" });
      const operation_id = createUuidV7();
      const input = { op: "submit", operation_id, ...p.body, executor: "claude_code" };
      const receipt = CliContributionReceiptSchema.parse(await send(input));
      expect(receipt).toMatchObject({ operation_id, executor: input.executor });
      expect(await send({ op: "receipt", operation_id })).toEqual(receipt);
      expect(await send({ ...input, executor: "codex" })).toMatchObject({
        error_code: "request.idempotency_conflict"
      });
      const page = await f.web(a, "/api/v1/projects/" + a.project + "/cli-contributions");
      expect(page.body).toMatchObject({ data: [receipt] });
    });
    await untouched(a);
  }, 30000);

  it("#414 真实写入已提交才断开，独立进程只查询，不补交或修改历史", async () => {
    const a = await f.author(),
      operation_id = createUuidV7();
    const calls: string[] = [];
    await withTerminal(f.origin, async ({ code, send }) => {
      const p = await pair(a, kinds, true, { code, secret: "" });
      intercept = (method, path, status) => {
        calls.push([method, path, status].join(" "));
        return method === "POST" && status === 201;
      };
      try {
        expect(await send({ op: "submit", ...p.body, operation_id })).toEqual({
          error_code: "system.dependency_unavailable"
        });
        const [original] =
          await f.admin`SELECT response_body FROM idempotency_keys WHERE idempotency_key=${key(operation_id)} AND status='succeeded'`;
        const expected = CliContributionReceiptSchema.parse(original?.["response_body"]);
        expect(expected.operation_id).toBe(operation_id);
        for (let i = 0; i < 2; i++) expect(await send({ op: "receipt", operation_id })).toEqual(expected);
        const read = "GET /api/cli/v1/receipts/" + operation_id + " 200";
        // 断线后只有原号查回。每次交付前还须用原委托向写作机确认一次权限。
        const confirm = "GET /api/cli/v1/status 200";
        expect(calls).toEqual(["POST /api/cli/v1/contributions 201", read, confirm, read, confirm]);
        const rows = await f.admin`SELECT id,body FROM cli_contributions WHERE grant_id=${p.grant_id}`;
        expect([...rows]).toEqual([{ id: expected.contribution_id, body: text }]);
      } finally {
        intercept = undefined;
      }
    });
    await untouched(a);
  }, 30000);
  it.each([true, false])("#414 核对期间授权到期，不能披露是否有回执，原记录存在 %s", async (exists) => {
    const a = await f.author(),
      p = await pair(a),
      op = createUuidV7();
    if (exists) expect((await f.cli(p.secret, path, p.body, key(op))).status).toBe(201);
    const result = await expireWhileWaiting(p.grant_id, () => f.cli(p.secret, "receipts/" + op));
    expect(result).toMatchObject({ status: 401, body: { error_code: "cli.grant_invalid" } });
    await untouched(a);
  });
  it("#414 同一操作号只还原本次授权的回执，换稿可对账，原登录失效及撤权后不可见", async () => {
    const a = await f.author(),
      b = await f.author();
    const p = await pair(a),
      other = await pair(b);
    const op = createUuidV7(),
      get = "receipts/" + op;
    const first = await f.cli(p.secret, path, p.body, key(op));
    expect(first.status).toBe(201);
    const receipt = z.object({ data: CliContributionReceiptSchema }).parse(first.body).data;
    expect(await f.cli(p.secret, get)).toMatchObject({
      status: 200,
      cache: "no-store",
      body: { data: receipt }
    });
    const inaccessible = async (target: typeof p) => {
      const denied = await f.cli(target.secret, get);
      expect(denied).toMatchObject({ status: 404, body: { error_code: "cli.resource_not_found" } });
      expect(JSON.stringify(denied)).not.toContain(receipt.contribution_id);
    };
    await inaccessible(other);
    const independent = await f.cli(other.secret, path, { ...other.body, kind: "review_note" }, key(op));
    expect(independent.status).toBe(201);
    expect(await f.cli(other.secret, get)).toMatchObject({
      status: 200,
      body: { data: { kind: "review_note", project_id: b.project } }
    });
    await f.admin`UPDATE chapters SET draft_content_temp='另一种结尾',draft_revision=3 WHERE id=${a.chapter}`;
    for (const id of [op, op.toUpperCase()]) {
      const read = await f.cli(p.secret, "receipts/" + id);
      expect(read.status).toBe(200);
      expect(z.object({ data: z.unknown() }).parse(read.body).data).toEqual(receipt);
    }
    expect((await f.cli(p.secret, get + "?chapter_id=" + a.chapter)).status).toBe(400);
    for (const id of [createUuidV7(), "00000000-0000-4000-8000-000000000001", "不是操作号"]) {
      expect(await f.cli(p.secret, "receipts/" + encodeURIComponent(id))).toMatchObject({
        status: 404,
        body: { error_code: "cli.resource_not_found" }
      });
    }
    expect((await p.revoke()).status).toBe(200);
    await inaccessible(await pair(a, kinds, true, pairing(), 3));
    await f.logout(b.token);
    for (const target of [p, other]) {
      expect(await f.cli(target.secret, get)).toMatchObject({
        status: 401,
        body: { error_code: "cli.grant_invalid" }
      });
    }
    expect(await f.admin`SELECT id FROM cli_contributions WHERE operation_id=${op}`).toHaveLength(2);
  });
  it("独立前台进程按问题依据交回三类内容，逐字回查而工具只收回执", async () => {
    const a = await f.author();
    await withTerminal(f.origin, async (terminal) => {
      const p = await pair(a, kinds, true, { code: terminal.code, secret: "" });
      const basis = z.object({ basis_id: z.uuid() }).parse(await terminal.send({ op: "context" }));
      expect(basis.basis_id).toBe(p.basis_id);
      for (const kind of kinds) {
        const operation_id = createUuidV7();
        const command = { op: "submit", operation_id, kind, text, basis_id: basis.basis_id };
        expect(await terminal.send({ ...command, source: "user" })).toEqual({
          error_code: "request.validation_failed"
        });
        const receipt = await terminal.send(command);
        expect(receipt).toMatchObject({
          operation_id,
          kind,
          basis_id: basis.basis_id,
          chapter_id: a.chapter,
          project_id: a.project,
          source: "external_cli"
        });
        expect(JSON.stringify(receipt)).not.toMatch(/第一行|留|原稿/u);
        expect(await terminal.send(command)).toEqual(receipt);
        const rows =
          await f.admin`SELECT body,kind FROM cli_contributions WHERE grant_id=${p.grant_id} AND operation_id=${operation_id}`;
        expect([...rows]).toEqual([{ body: text, kind }]);
      }
    });
    await untouched(a);
  }, 30000);
  it("独立的存储权限拒绝不能伪装成失效授权", async () => {
    const a = await f.author(),
      p = await pair(a);
    await f.admin`CREATE POLICY cli_contributions_denied_fixture ON cli_contributions AS RESTRICTIVE FOR INSERT WITH CHECK(false)`;
    try {
      expect(await f.cli(p.secret, path, p.body, key())).toMatchObject({
        status: 500,
        body: { error_code: "system.unknown" }
      });
      expect((await f.cli(p.secret)).status).toBe(200);
    } finally {
      await f.admin`DROP POLICY cli_contributions_denied_fixture ON cli_contributions`;
    }
  });
  it("最后一笔写入等待期间到期，拒绝交稿且不能生成成功回执", async () => {
    const a = await f.author(),
      p = await pair(a),
      op = key();
    const result = await expireWhileWaiting(p.grant_id, () => f.cli(p.secret, path, p.body, op));
    expect(result).toMatchObject({ status: 401, body: { error_code: "cli.grant_invalid" } });
    expect(await f.admin`SELECT id FROM cli_contributions WHERE grant_id=${p.grant_id}`).toHaveLength(0);
    expect(
      await f.admin`SELECT id FROM idempotency_keys WHERE idempotency_key=${op} AND status='succeeded'`
    ).toHaveLength(0);
  });
  it("同参重放只产生一份回执，不可通过同号改写正文", async () => {
    const a = await f.author(),
      p = await pair(a);
    for (const kind of kinds) {
      const operationId = createUuidV7();
      const data = { ...p.body, kind };
      const first = await f.cli(p.secret, path, data, key(operationId));
      expect(first.status).toBe(201);
      expect(first.cache).toBe("no-store");
      const receipt = z
        .object({
          data: z.strictObject({
            operation_id: z.literal(operationId),
            contribution_id: z.uuidv7(),
            kind: z.literal(kind),
            source: z.literal("external_cli"),
            project_id: z.literal(a.project),
            chapter_id: z.literal(a.chapter),
            basis_id: z.literal(p.basis_id),
            created_at: z.iso.datetime()
          }),
          meta: z.object({ request_id: z.uuid() })
        })
        .parse(first.body);
      const replay = await f.cli(p.secret, path, data, key(operationId.toUpperCase()));
      expect(replay).toMatchObject({ status: 201, body: { data: receipt.data } });
      const replayMeta = z.object({ meta: z.object({ request_id: z.uuid() }) }).parse(replay.body);
      expect(replayMeta.meta.request_id).not.toBe(receipt.meta.request_id);
      expect(await f.cli(p.secret, path, { ...data, text: text.trimEnd() }, key(operationId))).toMatchObject({
        status: 409,
        body: { error_code: "request.idempotency_conflict" }
      });
      const rows =
        await f.admin`SELECT id,kind,body,source,grant_id,basis_id FROM cli_contributions WHERE operation_id=${operationId}`;
      expect([...rows]).toEqual([
        {
          id: receipt.data.contribution_id,
          body: text,
          kind,
          source: "external_cli",
          grant_id: p.grant_id,
          basis_id: p.basis_id
        }
      ]);
      const [success] =
        await f.admin`SELECT status,response_body FROM idempotency_keys WHERE user_id=${a.userId} AND idempotency_key=${key(operationId)}`;
      expect(success).toEqual({ status: "succeeded", response_body: receipt.data });
    }
    await untouched(a);
  });

  it("先验原授权、只读范围和入站限制，再处理提交。身份、来源与正式决定均不可指定", async () => {
    const a = await f.author(),
      other = await pair(a, [], false),
      op = key();
    const tooBig = { ...other.body, text: "x".repeat(4 * 1024 * 1024) };
    expect(await f.cli(pairing().secret, path, tooBig, op)).toMatchObject({
      status: 401,
      body: { error_code: "cli.grant_invalid" }
    });
    expect(await f.cli(other.secret, path, tooBig, op)).toMatchObject({
      status: 403,
      body: { error_code: "cli.scope_denied" }
    });
    expect((await other.revoke()).status).toBe(200);
    const p = await pair(a);
    expect(await f.cli(p.secret, path, { ...tooBig, basis_id: p.basis_id }, op)).toMatchObject({
      status: 413,
      body: { error_code: "request.body_too_large" }
    });
    expect(await f.cli(p.secret, path, p.body)).toMatchObject({
      status: 400,
      body: { error_code: "request.idempotency_required" }
    });
    expect(await f.cli(p.secret, path, p.body, key("00000000-0000-4000-8000-000000000001"))).toMatchObject({
      status: 400,
      body: { error_code: "request.invalid_idempotency_key" }
    });
    const malformed = Buffer.from(JSON.stringify({ ...p.body, text: "x" }));
    malformed[malformed.lastIndexOf("x")] = 0xff;
    expect(await f.cli(p.secret, path, malformed, op)).toMatchObject({
      status: 400,
      body: { error_code: "request.validation_failed" }
    });
    for (const invalid of [
      { text: " \t\n" },
      { text: "\u0000" },
      { text: "🪁".repeat(500001) },
      { kind: "review.user_decided" },
      { source: "writer" },
      { tenant_id: a.tenantId },
      { chapter_id: a.chapter },
      { allow: ["draft"] }
    ]) {
      const result = await f.cli(p.secret, path, { ...p.body, ...invalid }, op);
      expect(result.status).toBe(400);
      expect(result.body).toMatchObject({ error_code: "request.validation_failed" });
    }
    const [keys] = await f.admin`SELECT count(*)::int AS n FROM idempotency_keys WHERE idempotency_key=${op}`;
    expect(keys?.["n"]).toBe(0);
    const long = "🪁".repeat(499997) + "\r\n ";
    const ok = await f.cli(p.secret, path, { ...p.body, text: long }, op);
    expect(ok.status).toBe(201);
    const [saved] = await f.admin`SELECT body FROM cli_contributions WHERE grant_id=${p.grant_id}`;
    expect(saved?.["body"] === long).toBe(true);
    await untouched(a);
  });
  it("已有回执不会随换稿被改写。另一次授权同号、越权和撤权后的原键不能取走结果", async () => {
    const a = await f.author(),
      p = await pair(a);
    const op = key();
    const first = await f.cli(p.secret, path, p.body, op);
    expect(first.status).toBe(201);
    await f.admin`UPDATE chapters SET draft_content_temp='新稿',draft_revision=3 WHERE id=${a.chapter}`;
    expect(await f.cli(p.secret, path, p.body, key())).toMatchObject({
      status: 409,
      body: { error_code: "cli.basis_changed" }
    });
    expect(await f.cli(p.secret, path, p.body, op)).toMatchObject({
      status: 201,
      body: { data: z.object({ data: z.unknown() }).parse(first.body).data }
    });
    expect((await p.revoke()).status).toBe(200);
    expect(await f.cli(p.secret, path, p.body, op)).toMatchObject({
      status: 401,
      body: { error_code: "cli.grant_invalid" }
    });
    const p2 = await pair(a, kinds, true, pairing(), 3);
    expect(await f.cli(p2.secret, path, p2.body, op)).toMatchObject({
      status: 409,
      body: { error_code: "request.idempotency_conflict" }
    });
    expect(await f.cli(p2.secret, path, p.body, key())).toMatchObject({
      status: 409,
      body: { error_code: "cli.basis_changed" }
    });
    expect((await p2.revoke()).status).toBe(200);
    const scope = await pair(a, ["discussion"], false);
    for (const kind of ["draft", "review_note"]) {
      expect(await f.cli(scope.secret, path, { ...scope.body, kind }, key())).toMatchObject({
        status: 403,
        body: { error_code: "cli.scope_denied" }
      });
    }
    expect(await f.cli(scope.secret, path, { ...scope.body, kind: "discussion" }, key())).toMatchObject({
      status: 201,
      body: { data: { chapter_id: null } }
    });
    const rows =
      await f.admin`SELECT grant_id,body FROM cli_contributions WHERE project_id=${a.project} ORDER BY created_at`;
    expect([...rows]).toEqual([
      { grant_id: p.grant_id, body: text },
      { grant_id: scope.grant_id, body: text }
    ]);
    const [current] =
      await f.admin`SELECT draft_content_temp,draft_revision FROM chapters WHERE id=${a.chapter}`;
    expect(current).toEqual({ draft_revision: 3, draft_content_temp: "新稿" });
  });
  it("本地检查拦截时仅保留一次脱敏事件，重放不会写稿或再审", async () => {
    const a = await f.author(),
      p = await pair(a);
    for (const kind of kinds) {
      const op = key();
      for (let n = 0; n < 2; n++) {
        const denied = await f.cli(p.secret, path, { ...p.body, kind, text: "原文标记示例拦截词" }, op);
        expect(denied).toMatchObject({ status: 422, body: { error_code: "content_safety.blocked" } });
      }
    }
    const events =
      await f.admin`SELECT payload FROM event_store WHERE project_id=${a.project} AND kind='content_safety.blocked'`;
    expect(events).toHaveLength(3);
    expect(JSON.stringify(events)).not.toMatch(/原文标记|示例拦截词/u);
    expect(await f.admin`SELECT id FROM cli_contributions WHERE project_id=${a.project}`).toHaveLength(0);
    await untouched(a);
  });

  it("与真实网页撤权同时到达，按最终存量核对两种先后顺序", async () => {
    const a = await f.author();
    for (let trial = 0; trial < 5; trial++) {
      const p = await pair(a);
      const submit = () => f.cli(p.secret, path, p.body, key());
      const [first, second] =
        trial === 0
          ? [await submit(), await p.revoke()]
          : trial === 1
            ? [await p.revoke(), await submit()]
            : await Promise.all([submit(), p.revoke()]);
      const submitted = trial === 1 ? second : first;
      const revoked = trial === 1 ? first : second;
      expect(revoked.status).toBe(200);
      expect(trial === 0 ? [201] : trial === 1 ? [401] : [201, 401]).toContain(submitted.status);
      const rows = await f.admin`SELECT id FROM cli_contributions WHERE grant_id=${p.grant_id}`;
      expect(rows).toHaveLength(submitted.status === 201 ? 1 : 0);
      expect((await submit()).status).toBe(401);
    }
    await untouched(a);
  });
  it("同号并发不多写。租户边界、只追加写入、原授权与依据由数据库核实", async () => {
    const a = await f.author(),
      other = await f.author(),
      p = await pair(a),
      op = key();
    const results = await Promise.all(Array.from({ length: 4 }, () => f.cli(p.secret, path, p.body, op)));
    expect(results.some((r) => r.status === 201)).toBe(true);
    for (const r of results)
      if (r.status !== 201)
        expect(r).toMatchObject({ status: 409, body: { error_code: "request.idempotency_in_progress" } });
    expect(await f.admin`SELECT id FROM cli_contributions WHERE grant_id=${p.grant_id}`).toHaveLength(1);
    const [privileges] =
      await f.admin`SELECT has_table_privilege(${roles.system},'cli_contributions','SELECT') AS system_read,
    has_table_privilege(${roles.app},'cli_contributions','UPDATE, DELETE') AS can_change`;
    expect(privileges).toEqual({ system_read: false, can_change: false });
    await f.admin.begin(async (tx) => {
      await tx`SET LOCAL ROLE ${tx(roles.app)}`;
      await tx`SELECT set_config('app.tenant_id',${other.tenantId},true),set_config('app.user_id',${other.userId},true)`;
      expect(await tx`SELECT id FROM cli_contributions WHERE grant_id=${p.grant_id}`).toHaveLength(0);
    });
    expect((await p.revoke()).status).toBe(200);
    const second = await pair(a);
    await expect(f.admin`INSERT INTO cli_contributions(id,tenant_id,user_id,project_id,grant_id,basis_id,operation_id,kind,body,source)
   VALUES(${createUuidV7()},${a.tenantId},${a.userId},${a.project},${p.grant_id},${second.basis_id},${createUuidV7()},'draft','样本','external_cli')`).rejects.toMatchObject(
      { code: "23503" }
    );
    await untouched(a);
  });
});
