/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：只在临时回环接收原生程序请求，逐帧核对待确认、已授权和退出。
 */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import { z } from "zod";
import {
  CliBeginPayloadSchema,
  CliCommandSchema,
  CliPairCodeSchema,
  createUuidV7,
  type CliAssistant
} from "@narrative-maestro/shared";
import type { Action } from "../maestro/results.ts";
import { clean, runChild, type Shell } from "./process.ts";
import type { Registration } from "../native/package.ts";

const frame = z.strictObject({
  v: z.literal(2),
  op: z.string(),
  session_id: z.uuidv7(),
  proof: CliPairCodeSchema,
  payload: z.record(z.string(), z.unknown())
});
export type Probe = (
  row: z.infer<typeof frame>,
  reply: (status: number, data: unknown) => void,
  disconnect: () => void,
  deny: () => void
) => void;

interface Binding {
  session_id: string;
  mode: "foreground";
  assistant: CliAssistant;
  device_name: string;
}
export type Trial = (
  command: Action,
  binding: Binding
) =>
  { data: unknown; status?: number; page?: unknown } | { error_code: string; status: number } | "disconnect";
export interface Scenario {
  readonly row: Registration;
  readonly cwd: string;
  readonly input: string;
  readonly human?: boolean;
  readonly status?: number;
  readonly handle: Trial;
}
async function parse(req: IncomingMessage) {
  if (
    req.method !== "POST" ||
    req.url !== "/api/cli/v1/session" ||
    req.headers.authorization ||
    req.headers["x-maestro-version"] !== "2"
  )
    throw new Error("回环端点或版本不符");
  const chunks: Buffer[] = [];
  for await (const part of req) {
    if (!Buffer.isBuffer(part)) throw new Error("请求字节无效");
    chunks.push(part);
  }
  return frame.parse(JSON.parse(Buffer.concat(chunks).toString("utf8")));
}

export async function loopback() {
  let entry: Registration["entry"] | undefined;
  let current: { id: string; proof: string; code: string; until: string; pending: boolean } | undefined;
  const seen = new Set<string>();
  let calls = 0;
  let rejected = false;
  let delay: (() => Promise<void>) | undefined;
  let trial: Trial | undefined;
  let probe: Probe | undefined;
  const server = createServer((req, res) => {
    void parse(req)
      .then(async (row) => {
        const meta = { request_id: createUuidV7(), trace_id: createUuidV7() };
        const reply = (status: number, data: unknown, page?: unknown) => {
          res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
          res.end(JSON.stringify({ data, meta, page }));
        };
        if (probe) {
          probe(
            row,
            reply,
            () => {
              res.destroy();
            },
            () => {
              res.writeHead(401, { "Content-Type": "application/json", "Cache-Control": "no-store" });
              res.end(JSON.stringify({ error_code: "cli.grant_invalid", ...meta }));
            }
          );
          return;
        }
        if (!entry) throw new Error("未登记");
        if (row.op === "pair.begin") {
          const begin = CliBeginPayloadSchema.parse(row.payload);
          const calculated = createHash("sha256")
            .update("nm-pair-v2", "ascii")
            .update(Buffer.from(row.proof, "base64url"))
            .digest("base64url");
          if (
            begin.entry_id !== entry.entry_id ||
            begin.assistant !== entry.assistant ||
            begin.mode !== "foreground" ||
            begin.pair_code !== calculated ||
            seen.has(row.session_id) ||
            seen.has(row.proof)
          )
            throw new Error("登记不符");
          seen.add(row.session_id);
          seen.add(row.proof);
          current = {
            id: row.session_id,
            proof: row.proof,
            code: calculated,
            until: new Date(Date.now() + 600000).toISOString(),
            pending: true
          };
          reply(201, { session_id: row.session_id, pair_code: calculated, pending_until: current.until });
          return;
        }
        if (row.session_id !== current?.id || row.proof !== current.proof) throw new Error("委托不符");
        if (trial) {
          if ("op" in row.payload) throw new Error("重复动作");
          const action = CliCommandSchema.parse({ op: row.op, ...row.payload });
          if (action.op === "exit") throw new Error("不允许向服务端发送本机退出指令");
          const value = trial(action, {
            session_id: current.id,
            mode: "foreground",
            assistant: entry.assistant,
            device_name: "本机"
          });
          if (value === "disconnect") {
            res.destroy();
            return;
          }
          if ("error_code" in value) {
            res.writeHead(value.status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
            res.end(JSON.stringify({ error_code: value.error_code, ...meta }));
          } else reply(value.status ?? 200, value.data, value.page);
          return;
        }
        if (row.op !== "status") throw new Error("本次只核对状态");
        z.strictObject({}).parse(row.payload);
        if (current.pending) {
          current.pending = false;
          if (delay) {
            const change = delay;
            delay = undefined;
            await change();
          }
          reply(200, { state: "pending", pending_until: current.until });
        } else
          reply(200, {
            scope: "catalog",
            expires_at: new Date(Date.now() + 3600000).toISOString(),
            binding: {
              session_id: current.id,
              device_name: "本机",
              assistant: entry.assistant,
              mode: "foreground"
            }
          });
      })
      .catch(() => {
        rejected = true;
        res.writeHead(400);
        res.end();
      });
  });
  server.on("connection", () => {
    calls++;
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("缺少回环夹具");
  const { port } = address;
  return {
    port,
    count: () => calls,
    async separate(handle: Probe, verify: () => Promise<void>) {
      probe = handle;
      try {
        await verify();
        assert.ok(!rejected);
      } finally {
        probe = undefined;
      }
    },
    run: async ({ row, cwd, input, human, status = 0, handle }: Scenario) => {
      entry = row.entry;
      current = undefined;
      trial = handle;
      try {
        const output = await runChild({
          cwd,
          exe: row.path,
          args: human ? ["connect"] : ["connect", "--jsonl"],
          input,
          status
        });
        confirmPair(current, output, rejected);
        return output;
      } finally {
        trial = undefined;
      }
    },
    async changeWhilePaired(row: Registration, cwd: string, change: () => Promise<void>) {
      // 安装位置不同就可能是另一个入口，不能沿用上一轮会话的登记或公开码。
      entry = row.entry;
      current = undefined;
      const before = calls;
      const output = await runChild({
        cwd,
        exe: row.path,
        args: ["connect", "--jsonl"],
        input: '{"op":"status"}\n',
        status: 1,
        afterFirstLine: async (line) => {
          confirmPair(current, line, rejected);
          if (line !== JSON.stringify({ pair_code: current.code }) || !current.pending)
            throw new Error("未收到本次配对的第一帧");
          assert.equal(calls - before, 1);
          await change();
        }
      });
      assert.equal(calls - before, 1);
      assert.ok(output.endsWith('{"error_code":"cli.grant_invalid"}\n'));
    },
    async changeBeforeResponse(row: Registration, cwd: string, change: () => Promise<void>) {
      entry = row.entry;
      delay = change;
      const before = calls;
      const output = await runChild({
        cwd,
        exe: row.path,
        args: ["connect", "--jsonl"],
        input: '{"op":"status"}\n',
        status: 1
      });
      assert.equal(calls - before, 2);
      assert.ok(
        !rejected && output.endsWith('{"error_code":"cli.grant_invalid"}\n') && !output.includes("pending")
      );
      console.log("状态响应前更换入口，迟到结果未交给旧前台");
    },
    async pair(row: Registration, cwd: string, shell: Shell, jsonl = shell === "direct") {
      entry = row.entry;
      const input = jsonl
        ? '{"op":"status"}\n{"op":"status"}\n{"op":"exit"}\n'
        : "status\r\nstatus\r\nexit\r\n";
      const before = calls;
      const output = await runChild({
        exe: row.path,
        args: ["connect", ...(jsonl ? ["--jsonl"] : [])],
        shell,
        cwd,
        input,
        env: {
          ...clean(cwd),
          NODE_USE_ENV_PROXY: "1",
          HTTP_PROXY: "http://127.0.0.1:1",
          NODE_OPTIONS: "--require=not-installed"
        }
      });
      confirmPair(current, output, rejected);
      assert.equal(calls - before, 3);
      if (jsonl) {
        const lines = output.trimEnd().split(/\r?\n/u);
        assert.equal(lines.length, 4);
        if (
          lines[0] !== JSON.stringify({ pair_code: current.code }) ||
          lines[1] !== JSON.stringify({ state: "pending", pending_until: current.until }) ||
          !lines[2]?.includes('"scope":"catalog"') ||
          lines[3] !== '{"ok":true}'
        )
          throw new Error("前台输出与回环确认不符");
      } else if (!output.includes("等待作者") || !output.includes("已授权") || !output.includes("已退出"))
        throw new Error("未完成交互式确认");
      console.log("核对前台配对、待确认、授权状态、退出与新进程隔离", shell, jsonl ? "JSONL" : "交互");
    },
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close((err) => {
          if (err) reject(err);
          else resolve();
        })
      );
    }
  };
}

function confirmPair<T extends { code: string; proof: string }>(
  current: T | undefined,
  output: string,
  rejected: boolean
): asserts current is T {
  if (!current || rejected || output.includes(current.proof) || !output.includes(current.code))
    throw new Error("公开码或委托校验失败");
}
