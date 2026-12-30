/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：每个隔离子进程仅申请一次委托或读取一次上下文。
 */
import { readFileSync } from "node:fs";
import { z } from "zod";
import { login, resume } from "../../scripts/native/independent.ts";
import { dispatch } from "../../scripts/native/mcp.ts";
import { readRegistration } from "../../scripts/native/files.ts";

const input = z
  .union([
    z.strictObject({ op: z.literal("login") }),
    z.strictObject({ op: z.enum(["request_access", "read_book"]), id: z.uuid() }),
    z.strictObject({ op: z.literal("context"), id: z.uuidv7() })
  ])
  .parse(JSON.parse(readFileSync(0, "utf8")));
const row = readRegistration(process.cwd());
if (!row) throw new Error("缺少测试登记");
const signal = AbortSignal.timeout(10000);
const result = await (async () => {
  switch (input.op) {
    case "request_access":
      return dispatch(row)("request_access", { scope: "project", project_id: input.id }, signal);
    case "read_book":
      return dispatch(row)("context", { project_id: input.id }, signal);
    case "login":
      return login(row, signal);
    case "context":
      return resume(row, { session_id: input.id, command: { op: "context" } }, signal);
  }
})();
process.stdout.write(JSON.stringify(result));
