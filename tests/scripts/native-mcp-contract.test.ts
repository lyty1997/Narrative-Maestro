/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：M06 在两版 stdio 下只切换宿主，固定合成业务响应，检查全部工具的契约和实际派发。
 */
import { once } from "node:events";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { parse } from "smol-toml";
import { z } from "zod";
import { hosts, planHosts } from "../../scripts/native/mcp-hosts.ts";
import { stageFile } from "../../scripts/native/install.ts";
import { readRegistration } from "../../scripts/native/files.ts";
import { PassThrough } from "node:stream";
import { expect, it } from "vitest";
import { stdio } from "../../scripts/native/mcp.ts";
import type { Tool } from "../../scripts/native/mcp-tools.ts";
const id = "018f1234-0000-7000-8000-000000000001";
const other = "018f1234-0000-7000-8000-000000000002";
const book = { project_id: id },
  visible = { ...book, title: "虚构灯塔" };
const op = { ...book, operation_id: id },
  basis = { ...op, basis_id: id };
const turn = { ...basis, expected_revision: 1, content: "灯塔" };
const created_at = "2026-01-01T00:00:00.000Z",
  pending_until = created_at;
const common = { ...basis, source: "external_cli", created_at };
const receipt = { ...common, contribution_id: other, chapter_id: id, kind: "draft" };
const turnResult = { ...common, turn_id: id, conversation_revision: 2 };
const page = { items: [visible], next_cursor: null };
const cases: Record<Tool, [object, object]> = {
  request_access: [
    { scope: "project", ...book },
    { session_id: id, pair_code: "A".repeat(43), pending_until }
  ],
  status: [
    { scope: "project", ...book },
    { status: { state: "pending", pending_until }, pending_operations: [], next_cursor: null }
  ],
  project_list: [{}, page],
  project_search: [{ q: "灯塔" }, page],
  project_show: [book, visible],
  context: [
    book,
    { question: "线索", basis_id: id, materials: [{ kind: "draft", id, revision: 2, text: "灯塔" }] }
  ],
  director_history: [book, { conversation_revision: 0, pending_turn: null, messages: [], next_cursor: null }],
  director_chat: [
    { ...turn, client_message_id: id },
    { ...turnResult, operation: "cli.director.chat", content: "灯塔", client_message_id: id }
  ],
  director_reply: [
    { ...turn, turn_id: id },
    {
      ...turnResult,
      operation: "cli.director.reply",
      user_message_id: id,
      assistant_message_id: other,
      user_sequence: 1,
      assistant_sequence: 2
    }
  ],
  submit: [{ ...basis, kind: "draft", text: "候选" }, receipt],
  receipt: [op, receipt]
};
const meta = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientCapabilities": {}
};
async function sample(host: string, modern: boolean, version = "1.0.0") {
  const input = new PassThrough(),
    output = new PassThrough();
  const calls: unknown[] = [];
  let denial = "",
    seq = 0;
  const running = stdio(
    version,
    async (tool, args) => {
      await Promise.resolve();
      calls.push([tool, args]);
      return denial ? { error_code: denial } : cases[tool][1];
    },
    input,
    output
  );
  async function ask(method: string, params: object = {}) {
    const reply = once(output, "data", { signal: AbortSignal.timeout(5000) });
    input.write(
      JSON.stringify({
        id: ++seq,
        jsonrpc: "2.0",
        method,
        params: modern ? { _meta: meta, ...params } : params
      }) + "\n"
    );
    const [buf] = (await reply) as [Buffer];
    return JSON.parse(buf.toString()) as {
      result?: {
        tools?: { name: string }[];
        isError?: boolean;
        structuredContent?: unknown;
        content?: { text: string }[];
      };
      error?: unknown;
    };
  }
  const call = (tool: string, args: object) =>
    ask("tools/call", { name: "maestro_" + tool, arguments: args });
  try {
    if (!modern) {
      await ask("initialize", {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: host, version: "1" }
      });
      input.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
    }
    const list = await ask("tools/list");
    expect(list.result?.tools?.map((t) => t.name).sort()).toEqual(
      Object.keys(cases)
        .map((t) => "maestro_" + t)
        .sort()
    );
    const record: unknown[] = [list];
    for (const [name, [args, data]] of Object.entries(cases)) {
      const before = calls.length;
      const bad = await call(name, { ...args, host: "invalid" });
      expect(bad.result?.isError ?? bad.error).toBeTruthy();
      expect(calls).toHaveLength(before);
      const ok = await call(name, args);
      expect(ok.result?.structuredContent, name).toEqual({ data });
      expect(JSON.parse(ok.result?.content?.[0]?.text ?? "null")).toEqual({ data });
      expect(calls.slice(before)).toEqual([[name, args]]);
      record.push(ok, bad);
    }
    for (const code of ["cli.scope_denied", "cli.grant_invalid"]) {
      denial = code;
      const failure = await call("context", book);
      expect(failure.result?.isError).toBe(true);
      expect(JSON.parse(failure.result?.content?.[0]?.text ?? "null")).toMatchObject({
        error_code: code,
        params: {}
      });
      record.push(failure);
    }
    expect((await ask("tools/list")).result).toEqual(list.result);
    return record;
  } finally {
    input.end();
    await running;
    output.destroy();
  }
}
it.each([false, true])("M06 同一夹具两宿主全量工具及错误响应一致，逐请求协议 %s", async (modern) => {
  const a = await sample("antigravity", modern);
  const b = await sample("codex", modern);
  expect(b).toEqual(a);
  // 对同一份实际响应单点变异，避免比较前丢掉 schema 或业务错误。
  const raw = JSON.stringify(b);
  for (const [from, to] of [
    ['"required":[', '"required":["extra",'],
    ["cli.scope_denied", "cli.grant_invalid"]
  ] as const) {
    const changed = raw.replace(from, to);
    expect(changed).not.toBe(raw);
    expect(JSON.parse(changed)).not.toEqual(a);
  }
});

const roots = process.env["NM_M06_INSTALLS"];
it.runIf(roots)(
  "M06 两个未配对安装目录分别从真实 JSON / TOML 登记启动，跨包对照",
  async () => {
    const dirs = (roots ?? "").split(";");
    expect(new Set(dirs).size).toBe(2);
    expect(dirs).toHaveLength(2);
    const baseline = new Map<boolean, unknown>();
    let release: string | undefined;
    for (const dir of dirs) {
      const row = readRegistration(dir);
      if (row?.entry.target !== null || row.mcp_hosts?.length) throw Error("只允许未配对的全新隔离安装");
      release ??= row.package.version;
      expect(row.package.version).toBe(release);
      const home = mkdtempSync(join(tmpdir(), "nm-contract-"));
      try {
        mkdirSync(join(home, ".gemini", "config"), { recursive: true });
        mkdirSync(join(home, ".codex"));
        const registration = { ...row };
        planHosts(undefined, registration, hosts, home)(stageFile, () => undefined);
        const read = (p: string) => readFileSync(join(home, p), "utf8");
        const entry = z.object({ command: z.string(), args: z.array(z.string()) }).strict();
        const ag = z
          .object({ mcpServers: z.object({ "narrative-maestro": entry }) })
          .parse(JSON.parse(read(".gemini/config/mcp_config.json"))).mcpServers["narrative-maestro"];
        const cx = z
          .object({ mcp_servers: z.object({ "narrative-maestro": entry }) })
          .parse(parse(read(".codex/config.toml"))).mcp_servers["narrative-maestro"];
        for (const [name, config] of [
          ["Antigravity", ag],
          ["Codex", cx]
        ] as const) {
          expect(config).toEqual({ command: row.path, args: ["mcp"] });
          for (const modern of [true, false]) {
            const child = spawn(config.command, config.args, {
              cwd: home,
              windowsHide: true,
              timeout: 45000
            });
            const closed = once(child, "close");
            const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
            let index = 0;
            async function send(method: string, params: object = {}) {
              const id = ++index;
              child.stdin.write(
                JSON.stringify({
                  id,
                  jsonrpc: "2.0",
                  method,
                  params: modern ? { _meta: meta, ...params } : params
                }) + "\n"
              );
              const line = await lines.next();
              if (line.done) throw Error("unexpected EOF");
              const response = z
                .object({
                  id: z.literal(id),
                  result: z
                    .object({
                      isError: z.boolean().optional(),
                      content: z.array(z.object({ text: z.string() })).optional()
                    })
                    .loose()
                })
                .parse(JSON.parse(line.value));
              return response.result;
            }
            try {
              if (!modern) {
                await send("initialize", {
                  protocolVersion: "2025-11-25",
                  capabilities: {},
                  clientInfo: { name, version: "1" }
                });
                child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
              }
              const list = await send("tools/list");
              const expected = await sample(name, modern, release);
              expect(list).toEqual((expected[0] as { result: unknown }).result);
              const results: unknown[] = [list];
              for (const [tool, [args]] of Object.entries(cases)) {
                const call = (fields: object) =>
                  send("tools/call", { name: "maestro_" + tool, arguments: fields });
                const bad = await call({ ...args, host: "invalid" });
                expect(bad.isError).toBe(true);
                const denial = await call(args);
                expect(denial.isError).toBe(true);
                expect(JSON.parse(denial.content?.[0]?.text ?? "null")).toMatchObject({
                  error_code: "cli.grant_invalid",
                  params: {}
                });
                results.push(bad, denial);
              }
              if (!baseline.has(modern)) baseline.set(modern, results);
              expect(results).toEqual(baseline.get(modern));
            } finally {
              child.stdin.end();
              expect((await closed)[0]).toBe(0);
            }
          }
        }
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    }
  },
  180000
);
