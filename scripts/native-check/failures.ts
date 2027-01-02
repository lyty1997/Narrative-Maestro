/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：逐进程核对错误声明、旧协议、断线、撤权和未知交稿结果，不记录原始帧。
 */

import assert from "node:assert/strict";
import { createUuidV7 } from "@narrative-maestro/shared";
import type { Registration } from "../native/package.ts";
import type { Trial } from "./pair.ts";
import { example, type RunScenario } from "./writing.ts";

const lines = (commands: unknown[]) => commands.map((c) => JSON.stringify(c)).join("\n") + "\n";
const status = { op: "status" };
const invalid = '{"error_code":"request.validation_failed"}';

export async function rejectChanges(row: Registration, cwd: string, run: RunScenario) {
  const { assistant } = row.entry;
  const other = assistant === "codex" ? "antigravity" : "codex";
  const base = { basis_id: createUuidV7(), operation_id: createUuidV7() };
  const submit = { ...base, op: "submit", kind: "discussion", text: "待核对" };
  const answer = {
    ...base,
    op: "director.reply",
    turn_id: createUuidV7(),
    content: "本轮",
    expected_revision: 2
  };
  const bad = [
    { ...submit, executor: other },
    { ...submit, executor: "codex_subagent" },
    { ...submit, executor: "future" },
    answer,
    { ...answer, executor: other },
    { ...answer, executor: "future" },
    { ...submit, assistant },
    { ...submit, entry_id: row.entry.entry_id },
    { ...submit, source: "external_cli" },
    { op: "renew.challenge", grant_id: createUuidV7(), operation_id: createUuidV7() },
    {
      op: "renew.confirm",
      grant_id: createUuidV7(),
      operation_id: createUuidV7(),
      challenge_id: createUuidV7(),
      signature: "AQ"
    },
    { ...status, for_renewal: true },
    { op: "pair.begin" },
    { op: "auth.logout" },
    { ...status, device_id: createUuidV7() },
    ...(assistant === "codex" ? [] : [{ ...answer, executor: "codex_subagent" }])
  ];
  const output = await run({
    cwd,
    row,
    input: lines(bad),
    handle: () => {
      throw new Error("不允许发送");
    }
  });
  const errors = output.trimEnd().split("\n").slice(1);
  assert.ok(errors.length === bad.length && errors.every((item) => item === invalid));
}

export async function failures(row: Registration, cwd: string, run: RunScenario) {
  const { common, allowed } = example();
  for (const start of ["director reply", "director reply  ", "submit 未知类型", "submit discussion  "]) {
    const observed: string[] = [];
    const input = [
      "status",
      start,
      "submit discussion 这行仍是正文",
      "context",
      "/取消",
      "status",
      "exit",
      ""
    ].join("\r\n");
    await run({
      row,
      cwd,
      human: true,
      input,
      handle: (cmd, binding) => {
        observed.push(cmd.op);
        return { data: { ...allowed, binding } };
      }
    });
    assert.deepEqual(observed, ["status", "status"]);
  }
  console.log("多轮输入中被拒绝或取消的段落未触发命令");
  const { assistant } = row.entry;
  const submit = {
    op: "submit",
    kind: "discussion",
    text: "保留原操作",
    basis_id: common.basis_id,
    operation_id: createUuidV7()
  };
  const check = { op: "receipt", operation_id: submit.operation_id };
  const receipt = {
    ...common,
    operation_id: submit.operation_id,
    kind: "discussion",
    chapter_id: allowed.chapter_id,
    contribution_id: createUuidV7(),
    executor: assistant
  };
  const stop = async (command: unknown, handle: Trial, code = "system.dependency_unavailable") => {
    let count = 0;
    const output = await run({
      cwd,
      row,
      status: 1,
      input: lines([command, command, status]),
      handle: (cmd, binding) => {
        count++;
        return handle(cmd, binding);
      }
    });
    assert.equal(count, 1);
    assert.ok(
      output.endsWith(JSON.stringify({ error_code: code }) + "\n") &&
        output.trimEnd().split("\n").length === 2
    );
  };
  await stop(status, () => ({ data: allowed }));
  await stop(status, (_, binding) => ({
    data: { ...allowed, binding: { ...binding, session_id: createUuidV7() } }
  }));
  await stop(status, (_, binding) => ({
    data: { ...allowed, binding: { ...binding, assistant: "antigravity" } }
  }));
  await stop(
    submit,
    () => ({ status: 400, error_code: "request.validation_failed" }),
    "request.validation_failed"
  );
  await stop(submit, () => ({ status: 401, error_code: "cli.grant_invalid" }), "cli.grant_invalid");
  await stop(submit, () => ({ status: 201, data: { ...receipt, executor: undefined } }));
  await stop(submit, () => ({ status: 201, data: { ...receipt, executor: "codex_subagent" } }));
  await stop(submit, () => ({ status: 201, data: { ...receipt, operation_id: createUuidV7() } }));
  await stop(submit, () => "disconnect");
  for (const failure of [
    { status: 500, error_code: "system.unknown" },
    { status: 503, error_code: "system.dependency_unavailable" }
  ]) {
    const received: string[] = [];
    const output = await run({
      row,
      cwd,
      input: lines([
        submit,
        submit,
        { ...submit, operation_id: createUuidV7() },
        { ...check, operation_id: createUuidV7() },
        check,
        status
      ]),
      handle: (cmd, binding) => {
        received.push(cmd.op);
        if (cmd.op === "submit") return failure;
        if (cmd.op === "receipt" && cmd.operation_id === submit.operation_id) return { data: receipt };
        if (cmd.op === "status") return { data: { ...allowed, binding } };
        throw new Error("未知结果期间收到了无关请求");
      }
    });
    assert.deepEqual(received, ["submit", "receipt", "status", "status"]);
    const answers = output.trimEnd().split("\n");
    assert.ok(
      answers.length === 7 &&
        answers[1]?.includes(failure.error_code) &&
        answers.slice(2, 5).every((l) => l.includes("request.idempotency_in_progress")) &&
        answers[5]?.includes(receipt.contribution_id) &&
        answers[6]?.includes(allowed.grant_id)
    );
  }
  // 只在原件已经到达后撤权，确认受限内容没有到达输出。
  const observed: string[] = [];
  const late = await run({
    row,
    cwd,
    status: 1,
    input: lines([status, { op: "context" }]),
    handle: (cmd, binding) => {
      observed.push(cmd.op);
      if (observed.length === 1) return { data: { ...allowed, binding } };
      if (cmd.op === "context")
        return {
          data: {
            basis_id: common.basis_id,
            question: "在途",
            materials: [{ ...allowed.materials[0], text: "不得交付" }]
          }
        };
      return { status: 401, error_code: "cli.grant_invalid" };
    }
  });
  assert.deepEqual(observed, ["status", "context", "status"]);
  assert.ok(late.endsWith('{"error_code":"cli.grant_invalid"}\n') && !late.includes("不得交付"));
  console.log("断线、旧协议、声明和操作号失配均停止，500 和 503 仅按原号核对，未重投");
}
