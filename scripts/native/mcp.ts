/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：为 stdio 限制帧与协议版本，将固定工具映射到已登记设备的 v3 分次调用。
 */

import { Readable, type Writable } from "node:stream";
import { finished } from "node:stream/promises";
import { z } from "zod";
import { serveStdio, StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { CLI_REQUEST_MS, CliSharedCommandSchema } from "@narrative-maestro/shared";
import { uniqueObject } from "../../packages/core/src/services/cli-device.ts";
import { lines, MAX_LINE_BYTES } from "../maestro/input.ts";
import { print } from "../maestro/display.ts";
import { writingServer, type Execute, type Tool } from "./mcp-tools.ts";
import type { Registration } from "./package.ts";
import { sharedDevice } from "./shared-device.ts";
import { login, resume } from "./independent.ts";
import { Delegation, LostSession, selectBook, sharedBookSessions } from "./delegation.ts";
import { bookPage } from "./book-page.ts";
import { pendingPage } from "./journal.ts";
import { requireCurrent } from "./files.ts";

const ops = {
  project_list: "project.list",
  project_search: "project.search",
  project_show: "project.show",
  context: "context",
  director_history: "director.history",
  director_chat: "director.chat",
  director_reply: "director.reply",
  submit: "submit",
  receipt: "receipt"
} as const satisfies Record<Exclude<Tool, "request_access" | "status">, string>;
const denied = { error_code: "cli.grant_invalid" } as const;
export function dispatch(registration: Registration): Execute {
  return async (tool, args, cancel) => {
    const signal = AbortSignal.any([cancel, AbortSignal.timeout(CLI_REQUEST_MS)]);
    signal.throwIfAborted();
    requireCurrent(registration);
    if (!sharedDevice(registration)) return denied;
    const { project_id, scope, session_id, ...fields } = args;
    try {
      if (tool === "request_access")
        return await login(registration, signal, z.string().parse(project_id ?? scope));
      if (tool === "status") {
        const id =
          typeof session_id === "string"
            ? session_id
            : selectBook(registration, z.string().parse(project_id ?? scope));
        const status = await resume(registration, { session_id: id, command: { op: "status" } }, signal);
        if ("error_code" in status) return status;
        return {
          status,
          ...pendingPage(new Delegation(registration, id), z.uuidv7().optional().parse(fields["cursor"]))
        };
      }
      if (tool === "project_show" || tool === "project_search" || tool === "project_list") {
        const sessions =
          tool === "project_show"
            ? [selectBook(registration, z.uuid().parse(project_id))]
            : sharedBookSessions(registration);
        const visible = [];
        for (const id of sessions) {
          signal.throwIfAborted();
          const status = await resume(registration, { session_id: id, command: { op: "status" } }, signal);
          if ("error_code" in status) {
            if (status.error_code === "cli.grant_invalid") continue;
            return status;
          }
          if (!("scope" in status) || status.scope !== "project" || !("binding" in status)) return denied;
          visible.push({
            project_id: status.project_id,
            title: status.title,
            grant_id: status.grant_id,
            session: id
          });
        }
        requireCurrent(registration);
        return bookPage(visible, args);
      }
      const id = selectBook(registration, z.uuid().parse(project_id));
      const command = CliSharedCommandSchema.parse({
        ...fields,
        op: ops[tool]
      });
      if (command.op === "exit") return denied;
      return await resume(registration, { session_id: id, command }, signal);
    } catch (e) {
      if (e instanceof LostSession) return denied;
      throw e;
    }
  };
}
const envelope = z.object({
  jsonrpc: z.literal("2.0"),
  id: z.union([z.number(), z.string()]).optional(),
  method: z.string(),
  params: z
    .object({ protocolVersion: z.string().optional(), _meta: z.record(z.string(), z.unknown()).optional() })
    .optional()
});
// SDK 仅用首帧选择协议代际。后续帧仍须核验版本，尤其不能将无声明流量解释为旧版写入。
async function* checked(input: Readable, output: Writable) {
  let era: "legacy" | "modern" | undefined;
  for await (const raw of lines(input)) {
    let msg;
    try {
      if (typeof raw !== "string") throw new Error();
      msg = uniqueObject(raw, envelope);
    } catch {
      await print(
        JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Invalid frame" } }),
        output
      );
      continue;
    }
    const version = msg.params?._meta?.["io.modelcontextprotocol/protocolVersion"];
    const init = msg.method === "initialize";
    const old = init && msg.params?.protocolVersion === "2025-11-25" && version === undefined;
    const capabilities = msg.params?._meta?.["io.modelcontextprotocol/clientCapabilities"];
    const modern =
      version === "2026-07-28" &&
      capabilities !== null &&
      typeof capabilities === "object" &&
      !Array.isArray(capabilities);
    if (era === "legacy" ? version !== undefined || init : !(old && !era) && (!modern || init)) {
      if (msg.id !== undefined)
        await print(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            error: { code: -32602, message: "Unsupported protocol version" }
          }),
          output
        );
      continue;
    }
    if (old) era = "legacy";
    else if (modern && msg.method !== "server/discover") era = "modern";
    yield Buffer.from(raw + "\n");
  }
}
export async function stdio(version: string, execute: Execute, input: Readable, output: Writable) {
  const guarded = Readable.from(checked(input, output), { objectMode: false });
  const transport = new StdioServerTransport(guarded, output, { maxBufferSize: MAX_LINE_BYTES + 1 });
  const handle = serveStdio(() => writingServer(version, execute), {
    transport,
    onerror: () => {
      console.error("MCP 请求未完成。");
    }
  });
  const stop = () => {
    guarded.destroy();
    input.destroy();
  };
  output.once("error", stop);
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    await finished(guarded, { cleanup: true });
    return 0;
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    output.off("error", stop);
    await handle.close();
  }
}
export function serveWriting(registration: Registration) {
  return stdio(registration.package.version, dispatch(registration), process.stdin, process.stdout);
}
