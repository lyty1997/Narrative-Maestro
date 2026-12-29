/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：独立请求只从标准输入取一个严格对象，逐一核对固定动作、原委托、执行方和提交种类。
 */

import { z } from "zod";
import {
  CliCommandSchema,
  CliSharedCommandSchema,
  CliGrantEndPayloadSchema,
  CliKindSchema,
  cliExecutorMatches,
  createUuidV7,
  type CliAssistant
} from "@narrative-maestro/shared";
import type { Action } from "../maestro/results.ts";
import { commandObject, lines } from "../maestro/input.ts";
import type { Readable } from "node:stream";

const reference = z.uuidv7().toLowerCase();
const begin = z.strictObject({ op: z.literal("pair.begin") });
const list = z.strictObject({ op: z.literal("remote.list") });
const end = CliGrantEndPayloadSchema.extend({ op: z.literal("auth.logout") });
export type Invocation =
  | z.infer<typeof begin>
  | z.infer<typeof list>
  | { session_id: string; command: Action | z.infer<typeof end> };
export class InvalidInput extends Error {
  readonly large: boolean;
  constructor(large = false) {
    super("独立命令或输入不符");
    this.large = large;
  }
}

const actions = new Map([
  ["auth login", "pair.begin"],
  ["remote list", "remote.list"],
  ["auth status", "status"],
  ["auth logout", "auth.logout"],
  ["project list", "project.list"],
  ["project search", "project.search"],
  ["project show", "project.show"],
  ["context", "context"],
  ["director history", "director.history"],
  ["director chat", "director.chat"],
  ["director reply", "director.reply"],
  ["receipt", "receipt"]
]);

interface ByBook {
  book: string;
  command: Action | z.infer<typeof end>;
}
export function parseAction(
  raw: string,
  op: string,
  kind: string | undefined,
  assistant: CliAssistant,
  shared = false,
  select?: (scope: string) => string
): Invocation | ByBook {
  const row = commandObject(raw);
  if (row?.["op"] !== op) throw new InvalidInput();
  if (op === "pair.begin") return begin.parse(row);
  if (op === "remote.list") return list.parse(row);
  const { session_id, scope, ...fields } = row;
  let book: string | undefined;
  if (scope !== undefined) {
    if (!shared || session_id !== undefined || (scope !== "catalog" && scope !== "project"))
      throw new InvalidInput();
    if (scope === "project") {
      book = z.uuid().toLowerCase().parse(fields["project_id"]);
      // 作品详情用同一个编号选择委托并指定查询目标。其余命令只在本机选书。
      if (op !== "project.show") delete fields["project_id"];
    } else book = "catalog";
  }
  const command =
    op === "auth.logout"
      ? end.parse(fields)
      : (shared ? CliSharedCommandSchema : CliCommandSchema).parse(fields);
  if (command.op === "exit" || (command.op === "submit" && command.kind !== kind)) throw new InvalidInput();
  if (book) return select ? { session_id: reference.parse(select(book)), command } : { book, command };
  if (shared) return { session_id: reference.parse(session_id), command };
  const checked =
    command.op === "submit" && command.executor === undefined ? { ...command, executor: assistant } : command;
  if (
    (checked.op === "submit" || checked.op === "director.reply") &&
    !cliExecutorMatches(assistant, checked.op, checked.executor)
  )
    throw new InvalidInput();
  return { session_id: reference.parse(session_id), command: checked };
}

export async function invocation(
  args: readonly string[],
  jsonl: boolean,
  assistant: CliAssistant,
  input: Readable,
  tty: boolean,
  shared = false,
  select?: (scope: string) => Promise<string>
): Promise<Invocation> {
  if (args.some((word) => !/^[a-z_]+$/u.test(word))) throw new InvalidInput();
  const kind = args[0] === "submit" && args.length === 2 ? CliKindSchema.safeParse(args[1]).data : undefined;
  const op = kind ? "submit" : actions.get(args.join(" "));
  if (!op) throw new InvalidInput();
  if (!jsonl) {
    if (op === "pair.begin" || op === "remote.list") return { op };
    if (tty)
      console.error("请粘贴本次命令的单行 JSON。查状态、退出、列书、读稿或读历史也可以只输入原委托编号。");
  }
  let line: string | undefined;
  for await (const row of lines(input)) {
    if (typeof row !== "string" || line !== undefined) throw new InvalidInput(row === null);
    line = row.replace(/\r$/u, "");
    if (tty) break;
  }
  if (line === undefined) throw new InvalidInput();
  if (!jsonl && reference.safeParse(line).success) {
    line = JSON.stringify({
      op,
      session_id: line,
      ...(op === "auth.logout" && { operation_id: createUuidV7() })
    });
  }
  let parsed: Invocation | ByBook;
  try {
    parsed = parseAction(line, op, kind, assistant, shared);
  } catch {
    throw new InvalidInput();
  }
  if (!("book" in parsed)) return parsed;
  if (!select) throw new InvalidInput();
  return { session_id: reference.parse(await select(parsed.book)), command: parsed.command };
}
