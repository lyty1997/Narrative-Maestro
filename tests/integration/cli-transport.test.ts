/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：独立运行前台工具与真实 Hono 适配器，核对本机请求次数、凭据边界和进程退出。
 */

import { sampleDevice } from "../scripts/device-sample.ts";
import { writingConnection } from "../../apps/api/src/cli/connection.ts";
import { permitActivation } from "../../apps/api/src/cli/activation.ts";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { closeSync, openSync } from "node:fs";
import { createServer, get, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createRequire } from "node:module";
import { Readable } from "node:stream";

import { z } from "zod";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DomainError } from "@narrative-maestro/core";
import { createUuidV7, type CliStatus } from "@narrative-maestro/shared";
import { rootLogger } from "../../apps/api/src/lib/logger.ts";
import { createApp, type AppDeps } from "../../apps/api/src/app.ts";
import { loadAppConfig } from "../../apps/api/src/config/env.ts";
import { lines, MAX_LINE_BYTES } from "../../scripts/maestro/input.ts";
import { testCli, withTerminal } from "../../scripts/e2e/cli-terminal.ts";
import { commands, type Command } from "../../scripts/maestro/commands.ts";
import type { FailureResult } from "../../scripts/maestro/transport.ts";

// 适配器仅属 API 包，用该包的解析路径，测试也走真实 Node 套接字。
const adapter = createRequire(new URL("../../apps/api/package.json", import.meta.url))(
  "@hono/node-server"
) as {
  createAdaptorServer(options: {
    fetch: ReturnType<typeof createApp>["fetch"];
    overrideGlobalObjects: false;
  }): Server;
};
const servers: Server[] = [];
async function start(server: Server): Promise<string> {
  servers.push(server);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("未监听");
  return `http://127.0.0.1:${address.port}`;
}
afterEach(async () => {
  for (const server of servers.splice(0)) {
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    await closed;
  }
});
const cliService: NonNullable<AppDeps["cliService"]> = {
  pairing: {
    activateDevice: () => Promise.reject(new Error("旧 CLI 不应激活设备")),
    deviceStates: () => Promise.reject(new Error("旧 CLI 不应列出设备")),
    disableDevice: () => Promise.reject(new Error("旧 CLI 不应禁用设备")),
    clearDevice: () => Promise.reject(new Error("旧 CLI 不应清理设备")),
    pendingDevices: () => Promise.reject(new Error("旧 CLI 不应检查写作机")),
    webOwner: () => Promise.reject(new Error("旧 CLI 不应查询工作台归属")),
    connectedDevice: () => Promise.reject(new Error("旧 CLI 不应核对设备")),
    begin: () => Promise.reject(new Error("旧 CLI 不应登记新申请")),
    preview: () => Promise.reject(new Error("旧 CLI 不应预览新申请"))
  },
  endSession: () => Promise.reject(new Error("旧 CLI 不应结束新版委托")),
  renewal: {
    status: () => Promise.reject(new Error("旧 CLI 不应检查本人确认状态")),
    challenge: () => Promise.reject(new Error("旧 CLI 不应申请本人挑战")),
    confirm: () => Promise.reject(new Error("旧 CLI 不应代替本人确认"))
  },
  sessionStatus: () => Promise.reject(new Error("旧 CLI 不应读取委托")),
  activity: () => Promise.reject(new Error("旧 CLI 不应调用网页计时")),
  history: {
    read: () => Promise.reject(new Error("意外读取助手历史")),
    author: () => Promise.reject(new Error("意外读取作者历史"))
  },
  director: {
    chat: () => Promise.reject(new Error("意外提问")),
    reply: () => Promise.reject(new Error("意外交回答案"))
  },
  catalog: {
    authorize: () => Promise.reject(new Error("意外签发书目许可")),
    revoke: () => Promise.reject(new Error("意外收回书目许可")),
    list: () => Promise.reject(new Error("意外读取书目许可")),
    search: () => Promise.reject(new Error("意外检索作品")),
    show: () => Promise.reject(new Error("意外取书名"))
  },
  status: () => Promise.reject(new DomainError("cli.grant_invalid")),
  context: () => Promise.reject(new DomainError("cli.grant_invalid")),
  closeContextReads: () => Promise.resolve(),
  submit: () => Promise.reject(new Error("意外交稿")),
  receipt: () => Promise.reject(new Error("意外核对回执")),
  contributions: () => Promise.reject(new Error("意外读取历史")),
  contribution: () => Promise.reject(new Error("意外查看详情")),
  create: () => Promise.reject(new Error("unexpected create")),
  list: () => Promise.reject(new Error("unexpected list")),
  detail: () => Promise.reject(new Error("旧 CLI 不应查看网页授权")),
  extend: () => Promise.reject(new Error("unexpected extension")),
  revoke: () => Promise.reject(new Error("unexpected revoke"))
};
const valkeyClient: NonNullable<AppDeps["valkeyClient"]> = {
  eval: () => Promise.reject(new Error("旧 CLI 不使用网页预览"))
};
it("同一共享设备回执丢失后可按原申请核对，不凭四个入口自动授权", async () => {
  const { device, test, activate } = sampleDevice(undefined, true);
  let pending = true;
  const activateDevice = vi.fn(() => {
    pending = false;
    return Promise.resolve(true);
  });
  const connectedDevice = vi.fn(() => Promise.resolve(device.deviceId));
  const service = {
    ...cliService,
    pairing: {
      ...cliService.pairing,
      activateDevice,
      connectedDevice,
      pendingDevices: () => Promise.resolve(pending ? [device.deviceId] : [])
    }
  };
  const channel = () => writingConnection(service, new AbortController().signal, () => device);
  const check = async () => {
    const handle = channel();
    const result = await handle(Buffer.from(JSON.stringify(test)));
    expect(result.finish).toBe(false);
    const final = await handle(Buffer.from(JSON.stringify(activate)));
    expect(final.finish).toBe(true);
    return final.body.toString("utf8");
  };
  expect(await check()).toContain("cli.grant_invalid");
  const stop = permitActivation(device.deviceId, () => Promise.resolve(true));
  try {
    expect(await check()).toContain('"activated":true');
  } finally {
    stop();
  }
  expect(await check()).toContain('"activated":true');
  expect(activateDevice).toHaveBeenCalledTimes(1);
  const result = await channel()(
    Buffer.from(
      JSON.stringify({
        v: 2,
        session_id: createUuidV7(),
        proof: Buffer.alloc(32).toString("base64url"),
        op: "status",
        payload: {}
      })
    )
  );
  expect(result.body.toString("utf8")).toContain("cli.grant_invalid");
  expect(connectedDevice).not.toHaveBeenCalled();
});
function api(env: Record<string, string>): Server {
  // 仅走无登录态的边界，任何业务依赖调用都会让本测试失败。
  const app = createApp({ config: loadAppConfig(env), cliService, valkeyClient } as AppDeps);
  return adapter.createAdaptorServer({ fetch: app.fetch, overrideGlobalObjects: false });
}
function probe(
  origin: string,
  headers: Record<string, string> = {},
  localAddress = "127.0.0.1"
): Promise<{
  status: number | undefined;
  body: string;
  cache?: string | undefined;
  requestId?: string | string[] | undefined;
}> {
  return new Promise((resolve, reject) => {
    const req = get(origin + "/api/cli/v1/status", { headers, localAddress, agent: false }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => {
        body += chunk;
      });
      res.on("error", reject);
      res.on("end", () => {
        resolve({
          status: res.statusCode,
          body,
          cache: res.headers["cache-control"],
          requestId: res.headers["x-request-id"]
        });
      });
    });
    req.on("error", reject);
  });
}

async function cli(
  origin: string,
  input: string,
  extra: Record<string, string> = {},
  jsonl = true
): Promise<{ code: number | null; out: string; err: string }> {
  const args = [...testCli.args, "--api", origin, ...(jsonl ? ["--jsonl"] : [])];
  const child = spawn(testCli.file, args, {
    shell: false,
    env: { NODE_ENV: "test", PATH: process.env["PATH"], HOME: process.env["HOME"], ...extra }
  });
  let out = "",
    err = "";
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    out += chunk;
  });
  child.stderr.on("data", (chunk: Buffer) => {
    err += chunk.toString();
  });
  const closed = once(child, "close");
  const timeout = setTimeout(() => {
    child.kill("SIGTERM");
  }, 12000);
  try {
    child.stdin.end(input);
    const [code] = (await closed) as [number | null];
    return { code, out, err };
  } finally {
    clearTimeout(timeout);
  }
}

// 复核与业务请求分别计数，不能靠额外的成功响应掩盖重投或遗漏的查询。
function statusCheck(fields: Partial<CliStatus>) {
  const data: CliStatus = {
    scope: "project",
    grant_id: createUuidV7(),
    project_id: createUuidV7(),
    basis_id: createUuidV7(),
    chapter_id: null,
    title: "虚构",
    materials: [],
    allow: [],
    state: "active",
    created_at: new Date().toISOString(),
    expires_at: new Date(Date.now() + 3600000).toISOString(),
    ...fields
  };
  const checked = vi.fn();
  return {
    checked,
    respond(req: IncomingMessage, res: ServerResponse) {
      if (req.url !== "/api/cli/v1/status" || req.method !== "GET") return false;
      checked();
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ data, meta: { request_id: createUuidV7(), trace_id: createUuidV7() } }));
      return true;
    }
  };
}

describe("#410 本机协作", () => {
  it("旧回环前台在取材响应与输出之间撤权，拒绝披露内容且不重读", async () => {
    const reads: string[] = [];
    const origin = await start(
      createServer((req, res) => {
        const path = req.url ?? "";
        reads.push(path);
        const meta = { request_id: createUuidV7(), trace_id: createUuidV7() };
        const closed = path === "/api/cli/v1/status";
        res.writeHead(closed ? 401 : 200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify(
            closed
              ? { ...meta, error_code: "cli.grant_invalid" }
              : { meta, data: { question: "只在核验后可见", basis_id: createUuidV7(), materials: [] } }
          )
        );
      })
    );
    const result = await cli(origin, '{"op":"context"}\n{"op":"exit"}\n');
    expect(result.out.includes("只在核验后可见")).toBe(false);
    expect(result.out).toContain("cli.grant_invalid");
    expect(reads).toEqual(["/api/cli/v1/context", "/api/cli/v1/status"]);
  }, 15000);
  it("#514 中文历史仅在明确请求后翻页，来源逐条区分，破损的回指和未授权字段拒显", async () => {
    const requests: string[] = [];
    const basis_id = createUuidV7(),
      turn_id = createUuidV7();
    const selectedQuestion = createUuidV7(),
      selectedAnswer = createUuidV7();
    const status = statusCheck({
      basis_id,
      history_message_ids: [selectedQuestion, selectedAnswer],
      director_chat: true,
      conversation_revision: 42,
      pending_turn_id: turn_id
    });
    let fault = "";
    const base = await start(
      createServer((req, res) => {
        if (status.respond(req, res)) return;
        const url = new URL(req.url ?? "/", "http://127.0.0.1");
        requests.push(url.search);
        const older = url.searchParams.get("cursor");
        const messages = [];
        const offset = older ? 0 : 2;
        for (let i = offset; i < (older ? offset + 2 : 42); i += 2) {
          const shared =
            i === 0
              ? { source: "platform", executor: null }
              : { source: "external_cli", executor: i === 4 ? "antigravity" : "codex" };
          const id = i === 0 ? selectedQuestion : createUuidV7();
          messages.push({
            ...shared,
            sequence: i + 1,
            id,
            role: "user",
            reply_to_message_id: null,
            content: fault ? "伪造的私信" : "开门\u001b[2J？"
          });
          messages.push({
            ...shared,
            sequence: i + 2,
            id: i === 0 ? selectedAnswer : createUuidV7(),
            role: "director",
            reply_to_message_id: fault === "reply" ? createUuidV7() : id,
            content: "等一等。"
          });
        }
        const page = { cursor: older, next_cursor: older ? null : "next", limit: 20, has_more: !older };
        const meta = { request_id: createUuidV7(), trace_id: createUuidV7() };
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            meta,
            page,
            data: {
              conversation_revision: 42,
              messages,
              pending_turn: {
                turn_id,
                basis_id,
                client_message_id: createUuidV7(),
                content: "门闩在哪里？",
                expected_revision: 42
              },
              ...(fault === "extra" ? { prompt: "原始内部指令" } : {})
            }
          })
        );
      })
    );
    const r = await cli(
      base,
      "director history earlier\ndirector history\ndirector history earlier\ndirector history earlier\nexit\n",
      {},
      false
    );
    expect(r.code).toBe(0);
    expect(r.err).toBe("");
    expect(requests).toEqual(["", "?cursor=next"]);
    expect(status.checked).toHaveBeenCalledTimes(2);
    expect(r.out.match(/外部助手 · Codex/gu)).toHaveLength(19);
    expect(r.out.match(/外部助手 · Antigravity/gu)).toHaveLength(1);
    expect(r.out.match(/站内 Director/gu)).toHaveLength(1);
    expect(r.out).toContain("开门\\u001b[2J？");
    expect(r.out).toContain("门闩在哪里？");
    expect(r.out).not.toMatch(/\u001b|turn_id|prompt|client_message_id|pending_turn/u);
    for (fault of ["extra", "reply"]) {
      const broken = await cli(base, "director history\nexit\n", {}, false);
      expect(broken.code).toBe(1);
      expect(broken.out + broken.err).not.toMatch(/伪造的私信|原始内部指令|门闩/u);
    }
  }, 30000);
  it("#513 只允许对话的中文终端能连续接话，故障回执不回显也不自动重发", async () => {
    const project_id = createUuidV7(),
      grant_id = createUuidV7(),
      basis_id = createUuidV7(),
      turn_id = createUuidV7(),
      created_at = new Date().toISOString();
    const writes: unknown[] = [];
    const server = await start(
      createServer((req, res) => {
        const meta = { request_id: createUuidV7(), trace_id: createUuidV7() };
        const headers = { "Content-Type": "application/json" };
        if (req.url === "/api/cli/v1/status") {
          res.writeHead(200, headers);
          res.end(
            JSON.stringify({
              meta,
              data: {
                scope: "project",
                grant_id,
                basis_id,
                project_id,
                chapter_id: null,
                title: "过桥",
                materials: [],
                allow: [],
                director_chat: true,
                conversation_revision: 4,
                pending_turn_id: null,
                state: "active",
                created_at,
                expires_at: new Date(Date.now() + 60000).toISOString()
              }
            })
          );
          return;
        }
        let raw = "";
        req.setEncoding("utf8").on("data", (part: string) => {
          raw += part;
        });
        req.on("end", () => {
          const body = z
            .object({ client_message_id: z.string().optional(), content: z.string() })
            .parse(JSON.parse(raw) as unknown);
          writes.push(JSON.parse(raw) as unknown);
          const operation_id = req.headers["idempotency-key"]?.toString().split(":")[1];
          const shared = { operation_id, project_id, turn_id, basis_id, created_at, source: "external_cli" };
          const data = req.url?.endsWith("/reply")
            ? {
                ...shared,
                operation: "cli.director.reply",
                user_message_id: createUuidV7(),
                assistant_message_id: createUuidV7(),
                executor: "codex",
                user_sequence: 5,
                assistant_sequence: 6,
                conversation_revision: 6
              }
            : {
                ...shared,
                operation: "cli.director.chat",
                client_message_id: body.client_message_id,
                conversation_revision: writes.length === 1 ? 4 : 6,
                content: writes.length === 1 ? body.content : "不应出现在终端的伪造问题"
              };
          res.writeHead(201, headers);
          res.end(JSON.stringify({ meta, data }));
        });
      })
    );
    const input =
      "status\ndirector chat 谁在桥上？\ndirector reply\n他走近了。\n/取消\ndirector reply\n守桥人\n等着来客。  \n/交回\ndirector chat 后来呢？\ndirector chat 再发一次？\nexit\n";
    const r = await cli(server, input, {}, false);
    expect(r.code).toBe(0);
    expect(r.err).toBe("");
    expect(writes).toHaveLength(3);
    expect(writes[0]).toMatchObject({ content: "谁在桥上？", expected_revision: 4, basis_id });
    expect(writes[1]).toEqual({
      content: "守桥人\n等着来客。  ",
      expected_revision: 4,
      executor: "codex",
      basis_id
    });
    expect(writes[2]).toMatchObject({ content: "后来呢？", expected_revision: 6, basis_id });
    expect(r.out).toContain("已保存到 Director 对话");
    expect(r.out).toContain("还无法确认提交结果");
    const numbers = Array.from(r.out.matchAll(/^对话编号 ([0-9a-f-]{36})$/gmu), (match) => match[1]);
    expect(numbers).toHaveLength(3);
    expect(r.out).toContain("receipt " + String(numbers[2]));
    expect(r.out).not.toMatch(/不应出现在终端|仅供阅读|operation_id|turn_id|basis_id|守桥人/u);
  });
  it("#512 中文查书只发送书名和作品号，控制字符与伪造的附加字段不能进入终端", async () => {
    const first = {
      project_id: createUuidV7(),
      title: "雨%_夜\u001b[2J",
      updated_at: new Date().toISOString()
    };
    const seen: string[] = [];
    const status = statusCheck({ project_id: first.project_id });
    const origin = await start(
      createServer((req, res) => {
        if (status.respond(req, res)) return;
        const url = new URL(req.url ?? "/", "http://127.0.0.1");
        seen.push(url.pathname + " " + (url.searchParams.get("q") ?? ""));
        const meta = { request_id: createUuidV7(), trace_id: createUuidV7() };
        const page = { cursor: null, next_cursor: null, limit: 20, has_more: false };
        const response = url.pathname.endsWith("/projects")
          ? { data: [first], page, meta }
          : { data: seen.length === 3 ? first : { ...first, text: "不应显示的原文" }, meta };
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(response));
      })
    );
    const user = await cli(
      origin,
      [
        "project list",
        "project search 雨%_",
        "project show ../context",
        "project show " + first.project_id,
        "exit"
      ].join("\n"),
      {},
      false
    );
    expect(user.code).toBe(0);
    expect(user.err).toBe("");
    expect(user.out).not.toContain("\u001b");
    expect(user.out.match(/雨%_夜\\u001b/gu)).toHaveLength(3);
    const path = "/api/cli/v1/projects";
    expect(seen).toEqual([path + " ", path + " 雨%_", path + "/" + first.project_id + " "]);
    const fake = await cli(
      origin,
      JSON.stringify({ op: "project.show", project_id: first.project_id }) + "\n"
    );
    expect(fake.code).toBe(1);
    expect(fake.out + fake.err).not.toContain("不应显示的原文");
  });
  it("#414 中文终端依次核对错号、夹带正文、重定向、未知和正确的历史回执", async () => {
    const operation_id = createUuidV7();
    const receipt = {
      operation_id,
      contribution_id: createUuidV7(),
      project_id: createUuidV7(),
      chapter_id: null,
      basis_id: createUuidV7(),
      kind: "discussion",
      source: "external_cli",
      created_at: "2025-11-10T00:00:00.000Z"
    };
    const paths: string[] = [];
    const check = statusCheck({
      basis_id: receipt.basis_id,
      project_id: receipt.project_id,
      allow: ["discussion"]
    });
    const origin = await start(
      createServer((req, res) => {
        if (check.respond(req, res)) return;
        paths.push((req.method ?? "") + " " + (req.url ?? ""));
        const meta = { request_id: createUuidV7(), trace_id: createUuidV7() };
        const index = paths.length;
        const status = index === 3 ? 302 : index === 4 ? 404 : 200;
        res.writeHead(status, {
          "Content-Type": "application/json",
          ...(index === 3 ? { Location: "/elsewhere" } : {})
        });
        const data =
          index === 1
            ? { ...receipt, operation_id: createUuidV7() }
            : index === 2
              ? { ...receipt, text: "伪造回执正文" }
              : receipt;
        res.end(
          JSON.stringify(index === 4 ? { ...meta, error_code: "cli.resource_not_found" } : { meta, data })
        );
      })
    );
    const result = await cli(
      origin,
      ["receipt ../context", ...Array<string>(5).fill("receipt " + operation_id), "exit"].join("\n"),
      {},
      false
    );
    expect(result.code).toBe(0);
    expect(result.err).toBe("");
    expect(paths).toEqual(Array<string>(5).fill("GET /api/cli/v1/receipts/" + operation_id));
    expect(check.checked).toHaveBeenCalledTimes(1);
    expect(result.out.match(/还无法确认提交结果/gu)).toHaveLength(3);
    expect(result.out).toContain("暂时查不到这次提交");
    expect(result.out).toContain("讨论建议");
    expect(result.out).toContain("2025");
    expect(result.out).not.toMatch(
      /external_cli|原稿未改动|伪造回执正文|basis_id|operation_id|\.{2}\/context/u
    );
  }, 30000);
  it("#523 交稿回执漏签、换签或补签均不能用作成功依据，也不自动重投", async () => {
    const basis_id = createUuidV7();
    const calls: unknown[] = [];
    const cases = [
      { send: "antigravity", receive: undefined },
      { send: "codex", receive: "claude_code" },
      { send: undefined, receive: "external_agent" }
    ];
    const origin = await start(
      createServer((req, res) => {
        let body = "";
        req.setEncoding("utf8").on("data", (s: string) => {
          body += s;
        });
        req.on("end", () => {
          const executor = cases[calls.length]?.receive;
          calls.push(JSON.parse(body) as unknown);
          res.writeHead(201, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              meta: { request_id: createUuidV7(), trace_id: createUuidV7() },
              data: {
                operation_id: req.headers["idempotency-key"]?.toString().split(":")[1],
                contribution_id: createUuidV7(),
                project_id: createUuidV7(),
                chapter_id: null,
                basis_id,
                kind: "discussion",
                source: "external_cli",
                executor,
                created_at: new Date().toISOString()
              }
            })
          );
        });
      })
    );
    const input = { basis_id, kind: "discussion", text: "保留空行\r\n\n尾空格  " };
    for (const { send: executor } of cases) {
      await withTerminal(origin, async ({ send }) => {
        expect(await send({ op: "submit", operation_id: createUuidV7(), ...input, executor })).toEqual({
          error_code: "system.dependency_unavailable"
        });
        expect(await send({ op: "submit", operation_id: createUuidV7(), ...input, executor })).toEqual({
          error_code: "request.idempotency_in_progress"
        });
      });
    }
    expect(calls).toStrictEqual(cases.map(({ send }) => (send ? { ...input, executor: send } : input)));
  }, 30000);
  it("旧前台写入已成功但状态复核断流，只能用原号查回", async () => {
    const project_id = createUuidV7(),
      basis_id = createUuidV7(),
      operation_id = createUuidV7();
    const receipt = {
      project_id,
      basis_id,
      operation_id,
      kind: "discussion",
      chapter_id: null,
      contribution_id: createUuidV7(),
      source: "external_cli",
      created_at: new Date().toISOString()
    };
    const check = statusCheck({ project_id, basis_id, allow: ["discussion"] });
    let interrupt = true;
    const calls: string[] = [];
    const server = await start(
      createServer((req, res) => {
        calls.push((req.method ?? "") + " " + (req.url ?? ""));
        if (req.url === "/api/cli/v1/status" && interrupt) {
          interrupt = false;
          res.destroy();
          return;
        }
        if (check.respond(req, res)) return;
        req.resume();
        res.writeHead(req.method === "POST" ? 201 : 200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({ meta: { request_id: createUuidV7(), trace_id: createUuidV7() }, data: receipt })
        );
      })
    );
    const write = { op: "submit", basis_id, operation_id, kind: "discussion", text: "回环对照" };
    const input = [
      write,
      { ...write, operation_id: createUuidV7() },
      { op: "receipt", operation_id },
      { op: "exit" }
    ];
    const result = await cli(server, input.map((command) => JSON.stringify(command)).join("\n") + "\n");
    expect(calls).toEqual([
      "POST /api/cli/v1/contributions",
      "GET /api/cli/v1/status",
      "GET /api/cli/v1/receipts/" + operation_id,
      "GET /api/cli/v1/status"
    ]);
    expect(result.code).toBe(0);
    expect(
      result.out
        .trim()
        .split("\n")
        .slice(1)
        .map((line) => JSON.parse(line) as unknown)
    ).toEqual([
      { error_code: "system.dependency_unavailable" },
      { error_code: "request.idempotency_in_progress" },
      receipt,
      { ok: true }
    ]);
  }, 15000);

  it("#414 丢失提交响应时只发一个 POST，查回两次都能定位首条记录", async () => {
    const operation_id = createUuidV7(),
      basis_id = createUuidV7();
    const receipt = {
      operation_id,
      basis_id,
      contribution_id: createUuidV7(),
      project_id: createUuidV7(),
      chapter_id: createUuidV7(),
      created_at: new Date().toISOString(),
      kind: "draft",
      source: "external_cli"
    };
    const reads = "/api/cli/v1/receipts/" + operation_id;
    const calls: string[] = [];
    let submitted = false;
    const check = statusCheck({
      basis_id,
      project_id: receipt.project_id,
      chapter_id: receipt.chapter_id,
      allow: ["draft"]
    });
    const origin = await start(
      createServer((req, res) => {
        if (check.respond(req, res)) return;
        calls.push((req.method ?? "") + " " + (req.url ?? ""));
        if (req.method === "POST") {
          req.resume().on("end", () => {
            submitted = req.headers["idempotency-key"] === "cli.contribution.create:" + operation_id;
            res.destroy();
          });
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({ data: receipt, meta: { request_id: createUuidV7(), trace_id: createUuidV7() } })
        );
      })
    );
    await withTerminal(origin, async ({ send }) => {
      expect(
        await send({ op: "submit", operation_id, basis_id, kind: "draft", text: "原笔迹不可重交" })
      ).toEqual({ error_code: "system.dependency_unavailable" });
      expect(submitted).toBe(true);
      for (const id of [operation_id.toUpperCase(), operation_id]) {
        expect(await send({ op: "receipt", operation_id: id })).toEqual(receipt);
      }
      for (const bad of [
        { operation_id, project_id: createUuidV7() },
        { operation_id: "00000000-0000-4000-8000-000000000001" },
        {}
      ]) {
        expect(await send({ op: "receipt", ...bad })).toEqual({ error_code: "request.validation_failed" });
      }
    });
    expect(calls).toEqual(["POST /api/cli/v1/contributions", "GET " + reads, "GET " + reads]);
    expect(check.checked).toHaveBeenCalledTimes(2);
  }, 30000);
  it("#413 非法编码整段丢弃并恢复，原文行首的字节序标记仍是正文", async () => {
    const input = Readable.from([
      Buffer.from("submit 候选稿\n已写部分\n"),
      Buffer.from([0xff]),
      Buffer.from("\nexit\n/交回\nsubmit 候选稿\n\ufeff后续  \n/交回\nexit\n")
    ]);
    const seen: (Command | FailureResult)[] = [];
    for await (const cmd of commands(lines(input), {
      basisId: createUuidV7(),
      print: () => Promise.resolve()
    })) {
      seen.push(cmd);
    }
    expect(seen).toMatchObject([
      { error_code: "request.validation_failed" },
      { op: "submit", text: "\ufeff后续  " },
      { op: "exit" }
    ]);
  });
  it("#413 中文终端多行输入保留正文里的命令和换行，取消、断尾不能提交", async () => {
    const basis = createUuidV7(),
      grant_id = createUuidV7(),
      project = createUuidV7(),
      chapter = createUuidV7();
    const bodies: unknown[] = [];
    const origin = await start(
      createServer((req, res) => {
        const meta = { request_id: createUuidV7(), trace_id: createUuidV7() };
        const headers = { "Content-Type": "application/json" };
        if (req.url === "/api/cli/v1/status") {
          res.writeHead(200, headers);
          res.end(
            JSON.stringify({
              meta,
              data: {
                scope: "project",
                grant_id,
                basis_id: basis,
                project_id: project,
                chapter_id: chapter,
                title: "潮水",
                materials: [],
                allow: ["draft"],
                state: "active",
                created_at: new Date().toISOString(),
                expires_at: new Date(Date.now() + 3600000).toISOString()
              }
            })
          );
          return;
        }
        let text = "";
        req.setEncoding("utf8").on("data", (chunk: string) => {
          text += chunk;
        });
        req.on("end", () => {
          bodies.push(JSON.parse(text) as unknown);
          const operation_id = req.headers["idempotency-key"]?.toString().split(":")[1];
          res.writeHead(201, headers);
          res.end(
            JSON.stringify({
              meta,
              data: {
                operation_id,
                contribution_id: createUuidV7(),
                project_id: project,
                chapter_id: chapter,
                basis_id: basis,
                source: "external_cli",
                kind: "draft",
                created_at: new Date().toISOString()
              }
            })
          );
        });
      })
    );
    for (const eol of ["\n", "\r\n"]) {
      const lines = [
        "status",
        "submit 候选稿",
        "取消前的内容",
        "/取消",
        "submit 候选稿",
        "exit",
        "//交回",
        "尾行🌘  ",
        "/交回",
        "submit 候选稿",
        "未完成的内容"
      ];
      const response = await cli(origin, lines.join(eol), {}, false);
      expect(response.code).toBe(0);
      expect(bodies.splice(0)).toEqual([
        { basis_id: basis, kind: "draft", text: ["exit", "/交回", "尾行🌘  "].join(eol) }
      ]);
      expect(response.out).toContain("已收到外部助手的候选稿");
      expect(response.out).toMatch(/交稿编号 [0-9a-f-]{36}/u);
      expect(response.out).not.toContain("操作号");
      expect(response.out + response.err).not.toMatch(
        /尾行|未完成的内容|取消前的内容|basis_id|external_cli/u
      );
    }
  }, 30000);
  it("#405 只有 context 会读正文，机器可逐字回读，中文终端不执行作品中的控制字符", async () => {
    const suffix = "\r\nexit\n\u001b[2J\u202e  ";
    const text = "🪁".repeat(500_000 - Array.from(suffix).length - "third_person".length) + suffix;
    const data = {
      question: "请查新线索",
      basis_id: createUuidV7(),
      materials: [
        { kind: "draft" as const, id: createUuidV7(), revision: 2, text },
        { kind: "rule" as const, id: createUuidV7(), revision: 1, text: "", perspective: "third_person" }
      ]
    };
    const paths: (string | undefined)[] = [];
    const check = statusCheck({
      basis_id: data.basis_id,
      materials: data.materials.map(({ kind, id, revision }) => ({
        kind,
        id,
        revision
      }))
    });
    const origin = await start(
      createServer((req, res) => {
        if (check.respond(req, res)) return;
        paths.push(req.url);
        const changed = paths.length === 1;
        res.writeHead(changed ? 409 : 200, { "Content-Type": "application/json" });
        const meta = { request_id: createUuidV7(), trace_id: createUuidV7() };
        res.end(
          JSON.stringify(
            changed
              ? { ...meta, error_code: "cli.basis_changed", params: { text: "不应出现在报错里" } }
              : { data, meta }
          )
        );
      })
    );
    const tool = await cli(
      origin,
      '{"op":"context","id":"extra"}\n{"op":"context"}\n{"op":"context"}\n{"op":"exit"}\n'
    );
    expect(tool.code).toBe(0);
    expect(tool.err).toBe("");
    const rows = tool.out.trimEnd().split("\n");
    expect(rows).toHaveLength(5);
    expect(rows[1]).toBe('{"error_code":"request.validation_failed"}');
    expect(rows[2]).toBe('{"error_code":"cli.basis_changed"}');
    expect(rows[3] === JSON.stringify(data)).toBe(true);
    const human = await cli(origin, "context\nexit\n", {}, false);
    expect(human.code).toBe(0);
    expect(human.out.includes("查新线索")).toBe(true);
    expect(human.out.includes("第三人称") && !human.out.includes("third_person")).toBe(true);
    expect(
      human.out.includes("\u001b") || human.out.includes("\u202e") || human.out.includes("basis_id")
    ).toBe(false);
    expect(paths).toEqual(Array<string>(3).fill("/api/cli/v1/context"));
    expect(check.checked).toHaveBeenCalledTimes(2);
  }, 30000);
  it("未知命令路径不进入诊断，缺失套接字元数据也不信任自报 Host", async () => {
    const app = createApp({
      config: loadAppConfig({ NODE_ENV: "test", LOCAL_CLI_ENABLED: "true" }),
      cliService,
      valkeyClient
    } as AppDeps);
    const factory: { child(fields: object): typeof rootLogger } = rootLogger;
    vi.spyOn(factory, "child").mockReturnValue(rootLogger);
    const info = vi.spyOn(rootLogger, "info").mockImplementation(() => undefined);
    const forged = await app.request("/api/cli/v1/status", { headers: { Host: "127.0.0.1:3002" } });
    expect(forged.status).toBe(404);
    await app.request("/api/cli/v1/path-marker");
    expect(JSON.stringify(info.mock.calls)).not.toContain("path-marker");
  });

  it.runIf(process.platform === "linux")(
    "配对首帧写入失败时停止读取并返回 1",
    async () => {
      const full = openSync("/dev/full", "w");
      try {
        const child = spawn(
          process.execPath,
          ["--experimental-strip-types", "scripts/maestro.ts", "--api", "http://127.0.0.1:3002", "--jsonl"],
          {
            stdio: ["pipe", full, "pipe"],
            env: { NODE_ENV: "test", NODE_NO_WARNINGS: "1" },
            timeout: 6000,
            killSignal: "SIGKILL"
          }
        );
        let errors = "";
        if (!child.stderr) throw new Error("没有创建诊断管道");
        child.stderr.setEncoding("utf8").on("data", (data: string) => {
          errors += data;
        });
        expect(await once(child, "close")).toEqual([1, null]);
        expect(errors).toBe("");
      } finally {
        closeSync(full);
      }
    },
    10000
  );

  it.skipIf(process.platform === "win32")(
    "首帧成功后读端关闭，交稿成功但回执无法写出时只提交一次并返回 1",
    async () => {
      const operation_id = createUuidV7(),
        basis_id = createUuidV7(),
        project_id = createUuidV7(),
        chapter_id = createUuidV7();
      const check = statusCheck({ basis_id, project_id, chapter_id, allow: ["draft"] });
      let calls = 0;
      const origin = await start(
        createServer((req, res) => {
          if (check.respond(req, res)) return;
          req.resume().on("end", () => {
            calls++;
            res.writeHead(201, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                data: {
                  operation_id,
                  basis_id,
                  contribution_id: createUuidV7(),
                  project_id,
                  chapter_id,
                  created_at: new Date().toISOString(),
                  kind: "draft",
                  source: "external_cli"
                },
                meta: { request_id: createUuidV7(), trace_id: createUuidV7() }
              })
            );
          });
        })
      );
      const child = spawn(
        process.execPath,
        ["--experimental-strip-types", "scripts/maestro.ts", "--api", origin, "--jsonl"],
        { env: { NODE_ENV: "test", NODE_NO_WARNINGS: "1" }, timeout: 8000, killSignal: "SIGKILL" }
      );
      const closed = once(child, "close");
      let errors = "";
      child.stderr.setEncoding("utf8").on("data", (data: string) => {
        errors += data;
      });
      try {
        await once(child.stdout, "data", { signal: AbortSignal.timeout(5000) });
        child.stdout.destroy();
        child.stdin.write(
          JSON.stringify({ op: "submit", operation_id, basis_id, kind: "draft", text: "测试稿" }) + "\n"
        );
        expect(await closed).toEqual([1, null]);
        expect(calls).toBe(1);
        expect(check.checked).toHaveBeenCalledTimes(1);
        expect(errors).toBe("");
      } finally {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
        await closed;
      }
    },
    12000
  );

  it.skipIf(process.platform === "win32")(
    "输出管道无人读取时 SIGTERM 仍能结束前台",
    async () => {
      const child = spawn(
        process.execPath,
        ["--experimental-strip-types", "scripts/maestro.ts", "--api", "http://127.0.0.1:3002", "--jsonl"],
        { shell: false, env: { NODE_ENV: "test" } }
      );
      const exited = once(child, "exit");
      const closed = once(child, "close");
      child.stderr.resume();
      const timeout = setTimeout(() => {
        child.kill("SIGKILL");
      }, 8000);
      try {
        // 只等首帧可读，保持管道打开，不消费输出。子进程退出后才排空。
        await once(child.stdout, "readable", { signal: AbortSignal.timeout(5000) });
        child.stdin.write("x\n".repeat(4000));
        await new Promise((resolve) => setTimeout(resolve, 500));
        child.kill("SIGTERM");
        expect(await exited).toEqual([0, null]);
      } finally {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
        child.stdout.resume();
        await closed;
        clearTimeout(timeout);
      }
    },
    12000
  );

  it("取消正在等待的请求时，进程退出，套接字确实关闭", async () => {
    const service = createServer();
    const origin = await start(service);
    const child = spawn(
      process.execPath,
      ["--experimental-strip-types", "scripts/maestro.ts", "--api", origin, "--jsonl"],
      {
        shell: false,
        env: { NODE_ENV: "test" }
      }
    );
    const closed = once(child, "close");
    child.stdout.resume();
    child.stderr.resume();
    const timeout = setTimeout(() => {
      child.kill("SIGKILL");
    }, 10000);
    try {
      const arrived = once(service, "request", { signal: AbortSignal.timeout(7000) });
      child.stdin.write('{"op":"status"}\n');
      const [request] = (await arrived) as [IncomingMessage];
      // Windows 强制终止子进程，对端可先收到连接重置。两端都必须等到实际关闭。
      const win = process.platform === "win32";
      const disconnected = new Promise<void>((resolve, reject) => {
        const deadline = setTimeout(() => {
          reject(new Error("取消后套接字未关闭"));
        }, 5000);
        request.socket.once("error", (error: NodeJS.ErrnoException) => {
          if (!win || error.code !== "ECONNRESET") reject(error);
        });
        request.socket.once("close", () => {
          clearTimeout(deadline);
          resolve();
        });
      });
      expect(child.kill("SIGINT")).toBe(true);
      const [status] = await Promise.all([closed, disconnected]);
      expect(status).toEqual(win ? [null, "SIGINT"] : [0, null]);
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
      await closed;
      clearTimeout(timeout);
    }
  }, 15000);

  it("只有显式开启的本机才能到达 status，浏览器、转发、异机不进入", async () => {
    for (const config of [
      { NODE_ENV: "development" },
      { NODE_ENV: "production", LOCAL_CLI_ENABLED: "true" }
    ]) {
      expect((await probe(await start(api(config)))).status).toBe(404);
    }
    const origin = await start(api({ NODE_ENV: "test", LOCAL_CLI_ENABLED: "true" }));
    const direct = await probe(origin);
    expect(direct.status).toBe(401);
    expect(direct.cache).toBe("no-store");
    expect(direct.requestId).toBeTruthy();
    expect(JSON.parse(direct.body)).toMatchObject({
      error_code: "cli.grant_invalid",
      params: {},
      request_id: direct.requestId
    });
    for (const header of [
      "Cookie",
      "Origin",
      "X-Forwarded-For",
      "Forwarded",
      "X-Real-IP",
      "Via",
      "Proxy-Authorization",
      "X-CSRF-Token",
      "Host"
    ]) {
      const blocked = await probe(origin, { [header]: "other.test" });
      expect(blocked.status, header).toBe(404);
      expect(blocked.body).not.toContain("other.test");
    }
    expect((await probe(origin, {}, "127.0.0.2")).status).toBe(404);
  });

  it("独立进程仅显式 status 发出一次请求，公开码可核验且标准流与诊断无密钥", async () => {
    const service = api({ NODE_ENV: "development", LOCAL_CLI_ENABLED: "true" });
    const origin = await start(service);
    let hits = 0,
      credential = "";
    service.prependListener("request", (req) => {
      hits++;
      credential = req.headers.authorization?.slice("Maestro ".length) ?? "";
    });
    let forwards = 0;
    const proxy = await start(
      createServer((_, res) => {
        forwards++;
        res.end();
      })
    );
    const result = await cli(
      origin,
      '{"op":"status","op":"exit"}\n{"op":"exit","\\u006fp":"status"}\n' +
        '{"op":"status","bad":1}\n{"op":"status"}\n{"op":"exit"}\n{"op":"status"}\n',
      { NODE_USE_ENV_PROXY: "1", HTTP_PROXY: proxy, http_proxy: proxy, NO_PROXY: "", NODE_DEBUG: "http" }
    );
    expect(result.code).toBe(0);
    expect(forwards).toBe(0);
    expect(hits).toBe(1);
    const bytes = Buffer.from(credential, "base64url");
    expect(bytes.length).toBe(32);
    // 只让断言输出布尔值，不打印密钥、原始日志或环境。
    expect((result.out + result.err).includes(credential)).toBe(false);
    const pair_code = createHash("sha256").update(bytes).digest("base64url");
    expect(
      result.out
        .trim()
        .split("\n")
        .map((s) => JSON.parse(s) as unknown)
    ).toEqual([
      { pair_code },
      { error_code: "request.validation_failed" },
      { error_code: "request.validation_failed" },
      { error_code: "request.validation_failed" },

      { error_code: "cli.grant_invalid" },
      { ok: true }
    ]);
  }, 20000);

  it("不解析替代目标、不跟随重定向、不回显响应或无效参数", async () => {
    let hits = 0;
    const origin = await start(
      createServer((_req, res) => {
        hits++;
        res.writeHead(307, { location: "/elsewhere" });
        res.end("server-marker");
      })
    );
    const response = await cli(origin, '{"op":"status"}\n');
    expect(hits).toBe(1);
    expect(response.code).toBe(1);
    expect(response.out + response.err).not.toContain("server-marker");
    for (const target of [
      origin.replace("127.0.0.1", "localhost"),
      origin + "/extra-marker",
      "http://127.0.0.1:65536"
    ]) {
      const rejected = await cli(target, "status\n", {}, false);
      expect(rejected.code).toBe(2);
      expect(rejected.out + rejected.err).not.toContain("extra-marker");
    }
    expect(hits).toBe(1);
    const end = await cli(origin, "", {}, false);
    expect(end.code).toBe(0);
    expect(end.out).toContain("作品分享码");
    expect(end.out).not.toContain("{");
  }, 30000);

  it("单行上限、上限加一、无末尾换行和错误后恢复", async () => {
    const limit = Buffer.alloc(MAX_LINE_BYTES, 97);
    const source = Readable.from([limit, Buffer.from("\n"), limit, Buffer.from("b\nexit")]);
    const results: (number | null)[] = [];
    for await (const text of lines(source)) results.push(text?.length ?? null);
    expect(results).toEqual([MAX_LINE_BYTES, null, 4]);
  });

  it("拒绝切换协议与超长错误响应，退出一次且只输出脱敏结果", async () => {
    for (const upgrade of [true, false]) {
      const origin = await start(
        createServer((_req, res) => {
          if (upgrade) {
            res.writeHead(101, { Connection: "Upgrade", Upgrade: "example" });
            res.end();
          } else {
            res.writeHead(401, { "content-type": "application/json" });
            res.end("marker".repeat(6000));
          }
        })
      );
      const result = await cli(origin, '{"op":"status"}\n');
      expect(result.code).toBe(1);
      expect(result.out.trim().split("\n").slice(1)).toEqual([
        '{"error_code":"system.dependency_unavailable"}'
      ]);
      expect(result.err).not.toContain("marker");
    }
  }, 30000);
});
