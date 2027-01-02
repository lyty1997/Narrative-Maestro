/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：实际发送 v2 回环请求，验证固定入口、分页、原号回执和逐帧限制。
 */

import { afterEach, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { z } from "zod";
import { CliPairCodeSchema, createUuidV7, type CliAssistant } from "@narrative-maestro/shared";
import { actions } from "../../scripts/native/session.ts";
import { explain } from "../../scripts/maestro/display.ts";
import {
  client,
  notice,
  digest,
  installPath,
  encode,
  receipt,
  manifest,
  type Registration
} from "../../scripts/native/package.ts";

const servers: Server[] = [],
  roots: string[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server.close((e) => {
        if (e) reject(e);
        else resolve();
      })
    );
  }
  for (const path of roots.splice(0)) rmSync(path, { recursive: true, force: true });
});

const id = createUuidV7;
const frame = z.strictObject({
  v: z.literal(2),
  op: z.string(),
  session_id: z.uuidv7(),
  proof: CliPairCodeSchema,
  payload: z.record(z.string(), z.unknown())
});
interface Answer {
  data: unknown;
  page?: unknown;
  status?: number;
}
async function fixture(assistant: CliAssistant = "codex") {
  // Windows 的 TEMP 可为短路径。模拟安装器写入的规范路径。
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "nm-524-")));
  roots.push(root);
  const responses: Answer[] = [];
  const sent: { op: string; payload: Record<string, unknown> }[] = [];
  const session_id = id(),
    secret = randomBytes(32);
  const binding = { assistant, session_id, mode: "foreground", device_name: "本机" };
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (part: Buffer) => chunks.push(part));
    req.on("end", () => {
      const next = responses.shift();
      const body = frame.safeParse(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      if (
        !next ||
        req.method !== "POST" ||
        req.url !== "/api/cli/v1/session" ||
        req.headers.authorization ||
        req.headers["x-maestro-version"] !== "2" ||
        !body.success ||
        body.data.session_id !== session_id ||
        body.data.proof !== secret.toString("base64url")
      ) {
        res.destroy();
        return;
      }
      sent.push({ op: body.data.op, payload: body.data.payload });
      res.writeHead(next.status ?? 200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      if (next.status && next.status >= 400) {
        res.end(
          JSON.stringify({
            error_code: next.data ?? "system.dependency_unavailable",
            request_id: id(),
            trace_id: id()
          })
        );
        return;
      }
      res.end(
        JSON.stringify({ data: next.data, page: next.page, meta: { request_id: id(), trace_id: id() } })
      );
    });
  });
  servers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("缺少回环端口");
  const { port } = address;
  const path = installPath(root, "1.2.0");
  const registration: Registration = {
    path,
    entry: { assistant, entry_id: id(), target: { kind: "local", port } },
    package: manifest.parse({
      version: "1.2.0",
      platform: process.platform,
      arch: process.arch,
      protocol: 2,
      files: { [client]: digest("程序"), [notice]: digest("许可") }
    })
  };
  mkdirSync(dirname(path));
  writeFileSync(join(root, receipt), encode(registration));
  const pending_until = new Date(Date.now() + 580000).toISOString();
  const send = actions(
    { secret, session_id, registration, signal: new AbortController().signal },
    pending_until
  );
  function authorization(
    grant: { project_id: string; basis_id: string } = { project_id: id(), basis_id: id() }
  ) {
    return {
      data: {
        scope: "project",
        grant_id: id(),
        project_id: grant.project_id,
        basis_id: grant.basis_id,
        chapter_id: null,
        director_chat: true,
        pending_turn_id: null,
        conversation_revision: 0,
        materials: [],
        allow: ["discussion"],
        title: "同名书",
        state: "active",
        created_at: new Date().toISOString(),
        expires_at: new Date(Date.now() + 3300000).toISOString(),
        binding
      }
    };
  }
  return { send, binding, pending_until, responses, sent, authorization };
}
const cursor = { cursor: null, next_cursor: null, limit: 20, has_more: false };

it.each([
  [500, "system.unknown"],
  [503, "gitea.unavailable"],
  [409, "request.idempotency_in_progress"]
] as const)("交稿返回 %i %s 后只核对原号，查无回执时仍不重投", async (status, error_code) => {
  const { responses, send, sent, authorization } = await fixture();
  const input = {
    op: "submit",
    basis_id: id(),
    operation_id: id(),
    kind: "discussion",
    text: "结尾"
  } as const;
  const query = { op: "receipt", operation_id: input.operation_id } as const;
  const receipt = {
    operation_id: input.operation_id,
    basis_id: input.basis_id,
    kind: input.kind,
    chapter_id: null,
    contribution_id: id(),
    project_id: id(),
    executor: "codex",
    source: "external_cli",
    created_at: new Date().toISOString()
  };
  responses.push(
    { status, data: error_code },
    { status: 404, data: "cli.resource_not_found" },
    { data: receipt },
    authorization(receipt),
    { status: 403, data: "cli.scope_denied" }
  );
  const result = await send(input);
  expect(result).toEqual({ error_code });
  expect(send.outstanding()).toBe(input.operation_id);
  const busy = { error_code: "request.idempotency_in_progress" };
  expect(await send({ ...input, operation_id: id() })).toEqual(busy);
  expect(await send({ ...query, operation_id: id() })).toEqual(busy);
  expect(await send(query)).toEqual({ error_code: "cli.resource_not_found" });
  expect(await send(input)).toEqual(busy);
  expect(await send(query)).toEqual(receipt);
  expect(send.outstanding()).toBeUndefined();
  expect(await send({ ...input, operation_id: id() })).toEqual({ error_code: "cli.scope_denied" });
  expect(sent.map((c) => c.op)).toEqual(["submit", "receipt", "receipt", "status", "submit"]);
  expect(explain(result, "submit")).toMatch(/receipt.*不要重复提交/u);
});

it.each(["撤权", "断线", "换书", "只读"] as const)(
  "前台写入后在线复核%s，未核实的回执不能解开原号",
  async (fault) => {
    const { send, sent, responses, authorization } = await fixture();
    const { data: grant } = authorization();
    const input = {
      op: "submit",
      basis_id: grant.basis_id,
      operation_id: id(),
      kind: "discussion",
      text: "回环夹具"
    } as const;
    const response = {
      operation_id: input.operation_id,
      basis_id: input.basis_id,
      kind: input.kind,
      project_id: grant.project_id,
      chapter_id: null,
      contribution_id: id(),
      created_at: grant.created_at,
      executor: "codex",
      source: "external_cli"
    };
    responses.push({ status: 201, data: response });
    if (fault === "撤权") responses.push({ status: 401, data: "cli.grant_invalid" });
    else if (fault === "断线") responses.push({ status: 503, data: "system.dependency_unavailable" });
    else
      responses.push({ data: fault === "换书" ? { ...grant, project_id: id() } : { ...grant, allow: [] } });
    if (fault === "撤权" || fault === "断线")
      expect(await send(input)).toEqual({
        error_code: fault === "撤权" ? "cli.grant_invalid" : "system.dependency_unavailable"
      });
    else await expect(send(input)).rejects.toThrow("作品或授权依据不一致");
    expect(send.outstanding()).toBe(input.operation_id);
    expect(await send({ ...input, operation_id: id() })).toEqual({
      error_code: "request.idempotency_in_progress"
    });
    expect(sent.map((r) => r.op)).toEqual(["submit", "status"]);
    if (fault === "断线") {
      responses.push({ data: response }, { data: grant });
      expect(await send({ op: "receipt", operation_id: input.operation_id })).toMatchObject({
        contribution_id: response.contribution_id
      });
      expect(send.outstanding()).toBeUndefined();
      expect(sent.map((r) => r.op)).toEqual(["submit", "status", "receipt", "status"]);
    }
  }
);

it.each(["撤权", "断线"] as const)("有效回执已交付，再次查回时%s不得复用旧回执", async (fault) => {
  const { send, sent, responses, authorization } = await fixture("antigravity");
  const active = authorization();
  const { basis_id, project_id, created_at } = active.data;
  const operation_id = id();
  const receipt = {
    basis_id,
    project_id,
    operation_id,
    created_at,
    kind: "discussion",
    chapter_id: null,
    contribution_id: id(),
    source: "external_cli",
    executor: "antigravity"
  };
  responses.push(
    { status: 201, data: receipt },
    active,
    { data: receipt },
    active,
    { data: receipt },
    fault === "撤权"
      ? { status: 401, data: "cli.grant_invalid" }
      : { status: 503, data: "system.dependency_unavailable" }
  );
  const query = { op: "receipt", operation_id } as const;
  expect(
    await send({ op: "submit", basis_id, operation_id, kind: "discussion", text: "联验" })
  ).toStrictEqual(receipt);
  expect(await send(query)).toStrictEqual(receipt);
  expect(await send(query)).toStrictEqual({
    error_code: fault === "撤权" ? "cli.grant_invalid" : "system.dependency_unavailable"
  });
  expect(sent.map((item) => item.op)).toEqual(["submit", "status", "receipt", "status", "receipt", "status"]);
  expect(sent.filter((item) => item.op === "receipt").map((item) => item.payload)).toEqual([
    { operation_id },
    { operation_id }
  ]);
});

it("写入已发出但回执损坏，原号在调用抛错后仍然有效", async () => {
  const { responses, send, sent } = await fixture();
  const input = {
    op: "submit",
    kind: "discussion",
    basis_id: id(),
    operation_id: id(),
    text: "原稿"
  } as const;
  responses.push({ status: 201, data: {} });
  await expect(send(input)).rejects.toThrow();
  expect(send.outstanding()).toBe(input.operation_id);
  expect(await send({ ...input, operation_id: id() })).toEqual({
    error_code: "request.idempotency_in_progress"
  });
  expect(sent.map((c) => c.op)).toEqual(["submit"]);
});

it("书目仅发原查询参数，检索和详情严格核对书名与作品号", async () => {
  const { responses, send, sent, binding } = await fixture("claude_code");
  const catalog = {
    data: { scope: "catalog", binding, expires_at: new Date(Date.now() + 600000).toISOString() }
  };
  const book = { project_id: id(), title: "一场雨", updated_at: new Date().toISOString() };
  responses.push(
    { data: [book], page: { ...cursor, limit: 1, next_cursor: "next", has_more: true } },
    catalog,
    { data: [book], page: { ...cursor, cursor: "next" } },
    catalog,
    { data: book },
    catalog,
    { data: [book], page: cursor },
    { data: book }
  );
  await expect(send({ op: "project.list", limit: 1 })).resolves.toEqual({
    items: [book],
    next_cursor: "next"
  });
  await expect(send({ op: "project.search", cursor: "next", q: "雨" })).resolves.toEqual({
    items: [book],
    next_cursor: null
  });
  await expect(send({ op: "project.show", project_id: book.project_id })).resolves.toEqual(book);
  await expect(send({ op: "project.search", q: "雪" })).rejects.toThrow("书目返回不匹配");
  const another = id();
  await expect(send({ op: "project.show", project_id: another })).rejects.toThrow("书名与所选作品不符");
  const check = { op: "status", payload: {} };
  expect(sent).toEqual([
    { op: "project.list", payload: { limit: 1 } },
    check,
    { op: "project.search", payload: { q: "雨", cursor: "next" } },
    check,
    { op: "project.show", payload: { project_id: book.project_id } },
    check,
    { op: "project.search", payload: { q: "雪" } },
    { op: "project.show", payload: { project_id: another } }
  ]);
});

it("允许分享其他助手的原问答，拒绝更换历史署名和游标", async () => {
  const { responses, send, authorization } = await fixture("antigravity");
  const from = { source: "external_cli", executor: "codex_subagent" };
  const q = { ...from, id: id(), role: "user", content: "问题", sequence: 1, reply_to_message_id: null };
  const a = { ...from, id: id(), role: "director", content: "答复", sequence: 2, reply_to_message_id: q.id };
  const data = { conversation_revision: 2, messages: [q, a], pending_turn: null };
  responses.push(
    { data, page: cursor },
    authorization(),
    { data: { ...data, messages: [q, { ...a, executor: "antigravity" }] }, page: cursor },
    { data, page: cursor },
    { data: { ...data, messages: [] }, page: { ...cursor, has_more: true, next_cursor: "older" } },
    { data, page: { ...cursor, cursor: "older", has_more: true, next_cursor: "older" } }
  );
  await expect(send({ op: "director.history" })).resolves.toEqual({ ...data, next_cursor: null });
  await expect(send({ op: "director.history" })).rejects.toThrow();
  await expect(send({ op: "director.history", cursor: "elsewhere" })).rejects.toThrow("历史分页不匹配");
  await expect(send({ op: "director.history" })).rejects.toThrow("历史分页不匹配");
  await expect(send({ op: "director.history", cursor: "older" })).rejects.toThrow("历史分页不匹配");
});

it.each([true, false])("历史仅能交付本人所选站内问答，对话权 %s 不扩大范围", async (enabled) => {
  const { responses, send, authorization, sent } = await fixture();
  const origin = { source: "platform", executor: null };
  const question = {
    ...origin,
    id: id(),
    role: "user",
    content: "问题",
    sequence: 1,
    reply_to_message_id: null
  };
  const answer = {
    ...origin,
    id: id(),
    role: "director",
    content: "回答",
    sequence: 2,
    reply_to_message_id: question.id
  };
  const data = { messages: [question, answer], pending_turn: null, conversation_revision: 2 };
  const approval = {
    data: {
      ...authorization().data,
      history_message_ids: [question.id, answer.id],
      ...(!enabled && {
        director_chat: undefined,
        pending_turn_id: undefined,
        conversation_revision: undefined
      })
    }
  };
  const other = id();
  const changed = [
    { ...question, id: other },
    { ...answer, id: id(), reply_to_message_id: other }
  ];
  responses.push(
    { data, page: cursor },
    approval,
    { data: { ...data, messages: changed }, page: cursor },
    approval
  );
  expect(await send({ op: "director.history" })).toMatchObject(data);
  await expect(send({ op: "director.history" })).rejects.toThrow("作品或授权依据不一致");
  expect(sent.map((s) => s.op)).toEqual(["director.history", "status", "director.history", "status"]);
});

it("等待确认只接受原期限，一旦获准不能换回待确认或换设备", async () => {
  const { send, responses, pending_until, binding } = await fixture();
  const pending = { state: "pending", pending_until };
  const active = { scope: "catalog", binding, expires_at: new Date(Date.now() + 600000).toISOString() };
  responses.push(
    { data: pending },
    { data: { ...pending, pending_until: active.expires_at } },
    { data: active },
    { data: pending },
    { data: { ...active, binding: { ...binding, device_name: "另一台" } } }
  );
  await expect(send({ op: "status" })).resolves.toEqual(pending);
  await expect(send({ op: "status" })).rejects.toThrow("申请不符");
  await expect(send({ op: "status" })).resolves.toEqual(active);
  await expect(send({ op: "status" })).rejects.toThrow("申请不符");
  await expect(send({ op: "status" })).rejects.toThrow("授权已变化");
});

it("32 KiB 按编码后的业务字节核对，超出时不建立连接", async () => {
  const { send, sent, responses, authorization } = await fixture();
  const payload = {
    operation_id: id(),
    basis_id: id(),
    expected_revision: 0,
    turn_id: id(),
    executor: "codex" as const,
    content: " 终 🌱"
  };
  payload.content += "a".repeat(32768 - Buffer.byteLength(JSON.stringify(payload)));
  const input = { op: "director.reply" as const, ...payload };
  await expect(send({ ...input, content: input.content + " " })).resolves.toEqual({
    error_code: "request.body_too_large"
  });
  expect(sent).toHaveLength(0);
  const result = {
    operation: "cli.director.reply",
    operation_id: input.operation_id,
    basis_id: input.basis_id,
    turn_id: input.turn_id,
    executor: input.executor,
    project_id: id(),
    source: "external_cli",
    created_at: new Date().toISOString(),
    conversation_revision: 2,
    user_sequence: 1,
    assistant_sequence: 2,
    user_message_id: id(),
    assistant_message_id: id()
  };
  responses.push({ status: 201, data: result }, authorization(result));
  await expect(send(input)).resolves.toEqual(result);
  expect(sent).toEqual([
    { op: "director.reply", payload },
    { op: "status", payload: {} }
  ]);
});

it("原号回执采用原记录，同为允许的主助手也不能替换历史子代理答案", async () => {
  const { send, responses, authorization } = await fixture();
  const input = {
    op: "director.reply" as const,
    operation_id: id(),
    basis_id: id(),
    turn_id: id(),
    content: "回答",
    expected_revision: 0,
    executor: "codex_subagent" as const
  };
  const old = {
    operation: "cli.director.reply",
    operation_id: input.operation_id,
    basis_id: input.basis_id,
    turn_id: input.turn_id,
    executor: input.executor,
    project_id: id(),
    source: "external_cli",
    created_at: new Date().toISOString(),
    conversation_revision: 2,
    user_sequence: 1,
    assistant_sequence: 2,
    user_message_id: id(),
    assistant_message_id: id()
  };
  const current = authorization(old);
  responses.push(
    { status: 201, data: old },
    current,
    { data: old },
    current,
    { data: { ...old, executor: "codex" } },
    current
  );
  await expect(send(input)).resolves.toEqual(old);
  const query = { op: "receipt" as const, operation_id: input.operation_id };
  await expect(send(query)).resolves.toEqual(old);
  await expect(send(query)).rejects.toThrow("原回执已更改");
});

it.each(["署名", "原轮", "依据", "版本", "完整"])(
  "结果未知后第一次查回也必须对应原回答 %s",
  async (mismatch) => {
    const { send, responses, sent, authorization } = await fixture();
    const input = {
      op: "director.reply" as const,
      operation_id: id(),
      basis_id: id(),
      turn_id: id(),
      content: "答复",
      executor: "codex_subagent" as const,
      expected_revision: 2
    };
    const revision = mismatch === "版本" ? 6 : 4;
    const reply = {
      operation: "cli.director.reply",
      operation_id: input.operation_id,
      project_id: id(),
      basis_id: mismatch === "依据" ? id() : input.basis_id,
      turn_id: mismatch === "原轮" ? id() : input.turn_id,
      executor: mismatch === "署名" ? "codex" : input.executor,
      conversation_revision: revision,
      source: "external_cli",
      created_at: new Date().toISOString(),
      user_message_id: id(),
      assistant_message_id: id(),
      user_sequence: revision - 1,
      assistant_sequence: revision
    };
    responses.push(
      { status: 503, data: null },
      { data: reply },
      authorization({ project_id: reply.project_id, basis_id: input.basis_id })
    );
    await expect(send(input)).resolves.toEqual({ error_code: "system.dependency_unavailable" });
    await expect(send(input)).resolves.toEqual({ error_code: "request.idempotency_in_progress" });
    const next = send({ op: "receipt", operation_id: input.operation_id });
    if (mismatch === "完整") await expect(next).resolves.toEqual(reply);
    else
      await expect(next).rejects.toThrow(
        /原操作署名不符|回执与本轮对话不符|授权依据不一致|回执的操作号或依据不符/u
      );
    expect(send.outstanding()).toBe(mismatch === "完整" ? undefined : input.operation_id);
    expect(sent.map((c) => c.op)).toEqual(["director.reply", "receipt", "status"]);
  }
);

it.each(["context", "receipt", "project.list", "director.history"] as const)(
  "单书状态确认后拒绝其他项目或依据的 %s 响应",
  async (op) => {
    const { authorization, send, responses } = await fixture();
    const time = new Date().toISOString();
    const { data: active } = authorization();
    responses.push({ data: active });
    await send({ op: "status" });
    const operation_id = id();
    if (op === "context") responses.push({ data: { basis_id: id(), question: "问题", materials: [] } });
    if (op === "receipt")
      responses.push({
        data: {
          operation_id,
          contribution_id: id(),
          project_id: id(),
          basis_id: active.basis_id,
          chapter_id: null,
          kind: "discussion",
          executor: "codex",
          source: "external_cli",
          created_at: time
        }
      });
    if (op === "project.list")
      responses.push({ data: [{ project_id: id(), title: active.title, updated_at: time }], page: cursor });
    if (op === "director.history")
      responses.push({
        data: {
          messages: [],
          conversation_revision: 0,
          pending_turn: {
            basis_id: id(),
            turn_id: id(),
            expected_revision: 0,
            client_message_id: id(),
            content: "问题"
          }
        },
        page: cursor
      });
    responses.push({ data: active });
    await expect(send(op === "receipt" ? { op, operation_id } : { op })).rejects.toThrow(
      "作品或授权依据不一致"
    );
  }
);
