/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在内存字节流验证两代真实 SDK 的发现、参数拒绝、错误脱敏及只读调用。
 */

import { once } from "node:events";
import { PassThrough } from "node:stream";
import { expect, it, vi } from "vitest";
import { stdio } from "../../scripts/native/mcp.ts";
import type { Execute } from "../../scripts/native/mcp-tools.ts";

const modern = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientCapabilities": {}
};
const clientInfo = { name: "fixture", version: "1" };
it.each([true, false])("协议发现与调用不跨越指定参数，现代模式 %s", async (current) => {
  const input = new PassThrough(),
    output = new PassThrough();
  const execute = vi.fn<Execute>(() => Promise.resolve({ items: [], next_cursor: null }));
  const handle = stdio("1.0.0", execute, input, output);
  let id = 0;
  async function ask(method: string, params: Record<string, unknown> = {}) {
    const answer = once(output, "data", { signal: AbortSignal.timeout(2000) });
    input.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: ++id,
        method,
        params: current ? { _meta: modern, ...params } : params
      }) + "\n"
    );
    const raw: unknown = (await answer)[0];
    return JSON.parse(String(raw)) as {
      result?: {
        tools?: {
          name: string;
          description: string;
          inputSchema: { properties: Record<string, { description?: string }> };
          outputSchema: unknown;
        }[];
        isError?: boolean;
      };
      error?: unknown;
    };
  }
  try {
    if (!current) {
      expect(
        await ask("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo })
      ).toMatchObject({ result: { protocolVersion: "2025-11-25" } });
      input.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
    }
    const list = await ask("tools/list");
    expect(list.error).toBeUndefined();
    expect(list.result?.tools?.map((t) => t.name).sort()).toEqual(
      "context director_chat director_history director_reply project_list project_search project_show receipt request_access status submit"
        .split(" ")
        .map((n) => "maestro_" + n)
    );
    for (const t of list.result?.tools ?? [])
      expect(t).toMatchObject({
        inputSchema: { type: "object", additionalProperties: false },
        outputSchema: { type: "object" }
      });
    const name = "maestro_project_list";
    const duplicate = once(output, "data", { signal: AbortSignal.timeout(2000) });
    input.write(
      '{"jsonrpc":"2.0","id":77,"method":"tools/call","params":{"name":"maestro_project_list","arguments":{"limit":1,"limit":2}}}\n'
    );
    expect(String((await duplicate)[0])).toContain("-32700");
    const project_id = "018f0000-0000-7000-8000-000000000001";
    const session_id = "018f0000-0000-7000-8000-000000000002";
    const check = (args: Record<string, string>) =>
      ask("tools/call", { name: "maestro_status", arguments: args });
    for (const args of [
      {},
      { scope: "project" },
      { project_id },
      { scope: "catalog", project_id },
      { scope: "catalog" },
      { session_id, project_id },
      { session_id, scope: "project", project_id }
    ]) {
      const wrong = await check(args);
      expect(Boolean(wrong.error ?? wrong.result?.isError)).toBe(true);
      expect(JSON.stringify(wrong)).toContain("project_id");
    }
    const status = list.result?.tools?.find((tool) => tool.name === "maestro_status");
    expect(status?.description).toContain('"scope":"project"');
    const fields = status?.inputSchema.properties;
    expect(fields?.["scope"]?.description).toContain("project_id");
    expect(fields?.["project_id"]?.description).toContain("scope");
    expect(fields?.["session_id"]?.description).toContain("申请");
    const hidden = await ask("tools/call", { name: "maestro_start_task", arguments: {} });
    expect(Boolean(hidden.error ?? hidden.result?.isError)).toBe(true);
    const invalid = await ask("tools/call", { name, arguments: { host: "wrong" } });
    expect(Boolean(invalid.error ?? invalid.result?.isError)).toBe(true);
    expect(execute).not.toHaveBeenCalled();
    expect(await ask("tools/call", { name, arguments: {} })).toMatchObject({
      result: { structuredContent: { data: { items: [], next_cursor: null } } }
    });
    expect(execute).toHaveBeenCalledTimes(1);
    execute.mockRejectedValueOnce(new Error("private-failure"));
    const failure = await ask("tools/call", { name, arguments: {} });
    expect(failure).toMatchObject({ result: { isError: true } });
    expect(JSON.stringify(failure)).not.toContain("private-failure");
    execute.mockResolvedValueOnce({ error_code: "cli.grant_invalid" });
    const denied = await ask("tools/call", { name: "maestro_context", arguments: { project_id } });
    expect(denied).toMatchObject({ result: { isError: true } });
    const message = JSON.stringify(denied);
    expect(message).toContain("cli.grant_invalid");
    expect(message).toContain("核对授权");
    expect(message).toContain("到期");
    expect(message).toContain("无需重新配对");
    expect(message).not.toContain(project_id);
    for (const args of [{ scope: "project", project_id }, { session_id }]) {
      execute.mockClear();
      const data = {
        status: { state: "pending", pending_until: "2026-12-24T10:00:00.000Z" },
        pending_operations: [],
        next_cursor: null
      };
      execute.mockResolvedValueOnce(data);
      expect(await check(args)).toMatchObject({ result: { structuredContent: { data } } });
      expect(execute).toHaveBeenCalledExactlyOnceWith("status", args, expect.any(AbortSignal));
    }
    if (current)
      expect(
        (
          await ask("tools/list", {
            _meta: { ...modern, "io.modelcontextprotocol/protocolVersion": "2099-01-01" }
          })
        ).error
      ).toBeDefined();
  } finally {
    input.end();
    await handle;
    input.destroy();
    output.destroy();
  }
});
