/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：以标准 MCP 客户端启动已核验的真实 Windows 程序，每个业务步骤使用新进程。
 */
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { CliContextSchema, CliPairPendingSchema, createUuidV7 } from "@narrative-maestro/shared";
import { isDeepStrictEqual } from "node:util";
import { dirname } from "node:path";
import { z } from "zod";
import { installed, verifyFiles } from "../native/files.ts";
import { digest } from "../native/package.ts";
import { guard, type Inventory } from "./lab.ts";

export const names = [
  "context",
  "director_chat",
  "director_history",
  "director_reply",
  "project_list",
  "project_search",
  "project_show",
  "receipt",
  "request_access",
  "status",
  "submit"
] as const;
type Tool = (typeof names)[number];
export interface Device {
  exe: string;
  device: string;
  binary: string;
  lab: Inventory;
}
export interface Book {
  project: string;
  title: string;
  chapter: string;
  revision: number;
  draft: string;
}

export function checkDevice(d: Device) {
  guard(process.platform === "win32");
  const row = installed(d.exe);
  const target = row.entry.target;
  guard(row.package.version === d.lab.version && row.package.files["narrative-maestro.exe"] === d.binary);
  guard(
    target?.kind === "ssh" &&
      target.host === d.lab.writer &&
      target.device_id === d.device &&
      digest(target.host_key) === d.lab.hostKey
  );
  verifyFiles(dirname(d.exe), row.package);
}
async function connected<T>(exe: string, version: string, act: (client: Client) => Promise<T>) {
  const client = new Client({ name: "nm-lab", version: "1.0.0" });
  const transport = new StdioClientTransport({
    command: exe,
    args: ["mcp"],
    cwd: dirname(exe),
    stderr: "ignore"
  });
  try {
    await client.connect(transport);
    const server = client.getServerVersion();
    guard(server?.name === "narrative-maestro" && server.version === version);
    const { tools, nextCursor } = await client.listTools();
    guard(
      !nextCursor &&
        isDeepStrictEqual(
          tools.map((t) => t.name).sort(),
          names.map((n) => "maestro_" + n)
        )
    );
    return await act(client);
  } finally {
    await client.close();
  }
}

// 预验只接受没有设备的临时安装。不能在这里为业务调用跳过 checkDevice。
export async function offlineDiscovery(exe: string) {
  const row = installed(exe);
  guard(row.entry.target === null && !row.mcp_hosts?.length && !row.skill_sha256 && !row.skill_copies);
  verifyFiles(dirname(exe), row.package);
  await connected(exe, row.package.version, async (client) => {
    const reply = await client.callTool({ name: "maestro_project_list", arguments: {} });
    guard(reply.isError === true && reply.structuredContent === undefined);
    const [item] = z
      .array(z.object({ type: z.literal("text"), text: z.string() }))
      .length(1)
      .parse(reply.content);
    guard(item);
    z.strictObject({
      error_code: z.literal("cli.grant_invalid"),
      params: z.strictObject({}),
      hint: z.string().optional()
    }).parse(JSON.parse(item.text));
  });
}
export async function invoke(
  d: Device,
  tool: Tool,
  args: Record<string, unknown>,
  deny?: "cli.scope_denied" | "cli.grant_invalid"
) {
  checkDevice(d);
  return connected(d.exe, d.lab.version, async (client) => {
    const reply = await client.callTool({ name: "maestro_" + tool, arguments: args });
    const text = z
      .array(z.object({ type: z.literal("text"), text: z.string() }))
      .length(1)
      .parse(reply.content)[0];
    guard(text);
    const payload: unknown = JSON.parse(text.text);
    if (deny) {
      guard(reply.isError === true && reply.structuredContent === undefined);
      z.strictObject({
        error_code: z.literal(deny),
        params: z.strictObject({}),
        hint: z.string().optional()
      }).parse(payload);
      return;
    }
    guard(!reply.isError && isDeepStrictEqual(payload, reply.structuredContent));
    return z.strictObject({ data: z.unknown() }).parse(payload).data;
  });
}
export async function empty(d: Device) {
  guard(isDeepStrictEqual(await invoke(d, "project_list", {}), { items: [], next_cursor: null }));
}
export async function request(d: Device, b: Book) {
  return CliPairPendingSchema.parse(
    await invoke(d, "request_access", { scope: "project", project_id: b.project })
  );
}
export async function readOnly(d: Device, b: Book, session: string) {
  const project_id = b.project;
  // 每次 invoke 都是独立进程。首次读不能先用原申请号建立本机选书索引。
  guard(
    isDeepStrictEqual(await invoke(d, "project_list", {}), {
      items: [{ project_id, title: b.title }],
      next_cursor: null
    })
  );
  const status = z
    .object({
      status: z.object({
        state: z.literal("active"),
        project_id: z.literal(project_id),
        allow: z.tuple([]),
        binding: z.object({ session_id: z.literal(session), sharing: z.literal("device") })
      }),
      pending_operations: z.tuple([])
    })
    .parse(await invoke(d, "status", { session_id: session }));
  guard(!status.pending_operations.length);
  const source = CliContextSchema.parse(await invoke(d, "context", { project_id }));
  const [m] = source.materials;
  guard(
    source.materials.length === 1 &&
      m?.id === b.chapter &&
      m.kind === "draft" &&
      m.revision === b.revision &&
      m.text === b.draft
  );
  return source.basis_id;
}
export async function checkIsolation(d: Device, b: Book, basis_id: string, others: string[]) {
  guard(others.length > 0 && !others.includes(b.project));
  for (const project_id of others) {
    await invoke(d, "context", { project_id }, "cli.grant_invalid");
    await invoke(d, "project_show", { project_id }, "cli.grant_invalid");
  }
  await invoke(
    d,
    "submit",
    {
      project_id: b.project,
      basis_id,
      operation_id: createUuidV7(),
      kind: "draft",
      text: "只读对照，不应保存。"
    },
    "cli.scope_denied"
  );
}
