/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：从已安装的程序交回两轮问答和三类贡献，逐字核对声明、原操作号及退出。
 */

import assert from "node:assert/strict";
import { cliExecutorLabel, createUuidV7, type CliReceipt } from "@narrative-maestro/shared";
import type { Registration } from "../native/package.ts";
import type { Scenario, Trial } from "./pair.ts";

export type RunScenario = (caseData: Scenario) => Promise<string>;
const kinds = ["discussion", "draft", "review_note"] as const;
export function example() {
  const project_id = createUuidV7(),
    basis_id = createUuidV7(),
    chapter_id = createUuidV7(),
    grant_id = createUuidV7();
  const created_at = new Date().toISOString();
  const source = "external_cli" as const;
  const common = { project_id, basis_id, source, created_at };
  const allowed = {
    project_id,
    basis_id,
    chapter_id,
    grant_id,
    created_at,
    scope: "project",
    title: "同名书",
    materials: [{ kind: "draft", id: chapter_id, revision: 2 }],
    allow: kinds,
    director_chat: true,
    conversation_revision: 0,
    pending_turn_id: null,
    state: "active",
    expires_at: new Date(Date.now() + 3540000).toISOString()
  };
  return { common, allowed };
}

async function write(row: Registration, cwd: string, run: RunScenario, eol: string, human: boolean) {
  const { assistant } = row.entry;
  const { allowed, common } = example();
  const { basis_id } = common;
  const body = ["纸页 ✍️  ", "", "status", "尾行 🌱   "].join(eol);
  const first = assistant === "codex" && !human ? "codex_subagent" : assistant;
  const saved = new Map<string, CliReceipt>();
  const requests: string[] = [];
  const turns = [createUuidV7(), createUuidV7()];
  let revision = 0;
  let pending: string | undefined;
  const handle: Trial = (cmd, binding) => {
    requests.push(cmd.op);
    if (cmd.op === "status") return { data: { ...allowed, binding } };
    if (cmd.op === "context")
      return {
        data: { basis_id, question: "怎么写？", materials: [{ ...allowed.materials[0], text: body }] }
      };
    if (cmd.op === "receipt") {
      const prior = saved.get(cmd.operation_id);
      assert.ok(prior);
      return { data: prior };
    }
    assert.ok("operation_id" in cmd && cmd.basis_id === basis_id && !saved.has(cmd.operation_id));
    const base = { ...common, operation_id: cmd.operation_id };
    let receipt: CliReceipt;
    if (cmd.op === "director.chat") {
      pending = turns[revision / 2];
      assert.ok(pending && cmd.expected_revision === revision && cmd.content === "下一段？");
      receipt = {
        ...base,
        operation: "cli.director.chat",
        turn_id: pending,
        conversation_revision: revision,
        content: cmd.content,
        client_message_id: cmd.client_message_id
      };
    } else if (cmd.op === "director.reply") {
      assert.ok(
        pending && cmd.turn_id === pending && cmd.expected_revision === revision && cmd.content === body
      );
      assert.ok(cmd.executor === (revision ? assistant : first));
      revision += 2;
      receipt = {
        ...base,
        operation: "cli.director.reply",
        executor: cmd.executor,
        turn_id: pending,
        conversation_revision: revision,
        user_message_id: createUuidV7(),
        assistant_message_id: createUuidV7(),
        user_sequence: revision - 1,
        assistant_sequence: revision
      };
      pending = undefined;
    } else {
      assert.ok(cmd.executor === assistant && cmd.text === body);
      receipt = {
        ...base,
        contribution_id: createUuidV7(),
        chapter_id: allowed.chapter_id,
        kind: cmd.kind,
        executor: cmd.executor
      };
    }
    saved.set(cmd.operation_id, receipt);
    return { status: 201, data: receipt };
  };
  const writes = [
    ...turns.flatMap((turn_id, i) => [
      {
        op: "director.chat",
        operation_id: createUuidV7(),
        basis_id,
        client_message_id: createUuidV7(),
        content: "下一段？",
        expected_revision: 2 * i
      },
      {
        op: "director.reply",
        turn_id,
        operation_id: createUuidV7(),
        basis_id,
        expected_revision: 2 * i,
        executor: i ? assistant : first,
        content: body
      }
    ]),
    ...kinds.map((kind) => ({ op: "submit", kind, text: body, operation_id: createUuidV7(), basis_id }))
  ];
  const replay = writes.map((w) => ({ op: "receipt", operation_id: w.operation_id })).reverse();
  const lines = human
    ? [
        "status",
        "context",
        ...turns.flatMap(() => ["director chat 下一段？", "director reply", body, "/交回"]),
        ...kinds.flatMap((kind) => ["submit " + kind, body, "/交回"])
      ]
    : [{ op: "status" }, { op: "context" }, ...writes, ...replay].map((w) => JSON.stringify(w));
  // 两种输入都以 EOF 结束，逐行模式末行可以没有换行。
  const output = await run({ row, cwd, input: lines.join(eol), human, handle });
  assert.equal(revision, 4);
  assert.equal(saved.size, writes.length);
  assert.deepEqual(requests, [
    "status",
    "context",
    "status",
    ...writes.flatMap((w) => [w.op, "status"]),
    ...(human ? [] : replay.flatMap((r) => [r.op, "status"]))
  ]);
  if (human) {
    assert.ok(output.includes(body.replaceAll("\r\n", "\n")) && output.includes(cliExecutorLabel(assistant)));
    for (const id of saved.keys()) assert.ok(output.includes(id));
  } else {
    const returned = output
      .trimEnd()
      .split(/\r?\n/u)
      .map((line): unknown => JSON.parse(line));
    assert.equal(returned.length, lines.length + 1);
    assert.ok(JSON.stringify(returned[2]).includes(JSON.stringify(body)));
    for (const [i, w] of writes.entries()) {
      const sent = returned[i + 3],
        read = returned[lines.length - i];
      // 不在断言报告里打印输入、正文或整份回执。
      assert.ok(
        Boolean(
          sent && typeof sent === "object" && "operation_id" in sent && sent.operation_id === w.operation_id
        )
      );
      assert.ok(JSON.stringify(sent) === JSON.stringify(read));
    }
  }
}

export async function writing(row: Registration, cwd: string, run: RunScenario) {
  for (const eol of ["\n", "\r\n"]) {
    await write(row, cwd, run, eol, false);
    await write(row, cwd, run, eol, true);
  }
  console.log(
    "交互及 UTF-8 JSONL",
    row.entry.assistant,
    "LF 与 CRLF 均逐字一致，两轮接话、三类贡献、原号回执、EOF 退出通过"
  );
}
