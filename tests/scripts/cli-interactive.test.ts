/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：覆盖终端联验的输入边界和判退条件，单元夹具不作为助手实答证据。
 */

import { Readable } from "node:stream";
import { expect, it } from "vitest";
import { createUuidV7, type CliContributionReceipt, type CliStatus } from "@narrative-maestro/shared";
import { interactiveCli } from "../../scripts/lib/cli-input-mode.mjs";
import {
  original,
  task,
  writingPair,
  checkWriting,
  sameQuestion,
  newAnswer
} from "../../scripts/e2e/cli-clues.ts";
import { takeWriting } from "../../scripts/e2e/cli-writing.ts";
import { commands, type Foreground } from "../../scripts/maestro/commands.ts";
import { lines } from "../../scripts/maestro/input.ts";

it.each(["director reply", "director reply  ", "director chat", "submit 未知", "submit discussion   "])(
  "拒绝或取消 %s 后跳过整个段落，输入的命令字样不能独立执行",
  async (intro) => {
    const input = Readable.from([
      Buffer.from([intro, "submit discussion 只是正文", "context", "//交回", "/取消", "status"].join("\r\n"))
    ]);
    const results = [];
    for await (const row of commands(lines(input), {
      basisId: createUuidV7(),
      print: () => Promise.resolve()
    }))
      results.push(row);
    expect(results).toEqual([
      { error_code: intro.startsWith("director") ? "cli.scope_denied" : "request.validation_failed" },
      { op: "status" }
    ]);
  }
);

it("原生 Codex 交互按原轮确认隔离交回，下一轮与取消均不沿用", async () => {
  const input = Readable.from([
    Buffer.from(
      "director reply\r\n子代理  \r\n/交回\r\n2\r\ndirector reply 主助手  \r\n1\r\ndirector reply 取消\r\n0\r\nexit\r\n"
    )
  ]);
  const human: Foreground = {
    assistant: "codex",
    confirmReply: true,
    print: () => Promise.resolve(),
    basisId: createUuidV7(),
    dialog: { revision: 0, pending: createUuidV7() }
  };
  const results = [];
  for await (const row of commands(lines(input), human)) {
    results.push(row);
    human.dialog = { revision: 2, pending: createUuidV7() };
  }
  expect(results).toMatchObject([
    { op: "director.reply", expected_revision: 0, executor: "codex_subagent", content: "子代理  " },
    { op: "director.reply", expected_revision: 2, executor: "codex", content: "主助手  " },
    { error_code: "request.validation_failed" },
    { op: "exit" }
  ]);
});

it("其他助手与旧仓库终端不读取 Codex 交接确认行", async () => {
  const results = [];
  for (const owner of [{ assistant: "claude_code" as const, confirmReply: true }, {}]) {
    const input = Readable.from([Buffer.from("director reply 正文\nstatus\n")]);
    for await (const row of commands(lines(input), {
      ...owner,
      print: () => Promise.resolve(),
      basisId: createUuidV7(),
      dialog: { revision: 0, pending: createUuidV7() }
    }))
      results.push(row);
  }
  expect(results).toMatchObject([
    { executor: "claude_code" },
    { op: "status" },
    { executor: "codex" },
    { op: "status" }
  ]);
});

it("只为显式指定的 CLI 终端演练传输入，选项有误和重定向时不得改跑固定场景", () => {
  expect(interactiveCli(["cli-m1"], false, false)).toBe(false);
  expect(interactiveCli(["m1", "--interactive"], true, true)).toBe(false);
  for (const argv of [
    ["cli-m1", "--interactive"],
    ["cli-m1", "--", "--interactive"]
  ]) {
    expect(interactiveCli(argv, true, true)).toBe(true);
    expect(() => interactiveCli(argv, true, false)).toThrow("终端");
    expect(() => interactiveCli(argv, false, true)).toThrow("终端");
  }
  for (const extra of [["--interactive", "--interactive"], ["--"], ["--auto"], ["yes", "--interactive"]]) {
    expect(() => interactiveCli(["cli-m1", ...extra], true, true)).toThrow("用法");
  }
});

it("只有一处线索变化。原答复、重复题面、只换物件、混入旧线索均判退", () => {
  const [a, b] = writingPair();
  expect(a).not.toBe(b);
  expect(original(a).replace(a, b)).toBe(original(b));
  for (const kind of ["draft", "review_note"] as const) {
    const old = { kind, text: "试写" + a + "，未变。" };
    const prior = { clue: a, answers: [old] };
    for (const text of [
      old.text,
      b,
      original(b),
      "缺少逐字原件" + b.replace("「", "［"),
      "试写" + b + "，未变！",
      "试写" + b + "，未变。\u200b",
      b + "还有" + a,
      b + "还有" + a.slice(0, 1) + "\u200b" + a.slice(1)
    ]) {
      expect(checkWriting({ kind, text }, b, prior)).toBeTruthy();
    }
    expect(checkWriting({ kind, text: "另一个问题" + b }, b, prior)).toBeUndefined();
  }
});

it("换稿后两份交接材料只允许物件及其工作稿版本变化，追问与共享问答须逐字一致", () => {
  const [a, b] = writingPair();
  const frame = (clue: string, revision: number) => ({
    clue,
    revision,
    packet:
      "作品出处 · 《样书》 · 渡口来信 · 工作稿第" +
      String(revision) +
      "版\n" +
      original(clue) +
      "\n获准提问 · 前问\n获准回答 · 前答\n本轮问题 · 继续吗？"
  });
  const first = frame(a, 8);
  const next = frame(b, 9);
  expect(sameQuestion(first, next)).toBe(true);
  for (const changed of [
    frame(a, 9),
    frame(b, 8),
    frame(b, 10),
    ...["前问", "前答", "样书", "继续吗？", b].map((part) => ({
      ...next,
      packet: next.packet.replace(part, "不同")
    })),
    { ...next, packet: next.packet + "\n另有旧问答" },
    { ...next, packet: next.packet.replace("第9版", "第8版") }
  ])
    expect(sameQuestion(first, changed)).toBe(false);
  expect(
    sameQuestion(
      { ...first, packet: first.packet.replace(a, "删除") },
      { ...next, packet: next.packet.replace(b, "删除") }
    )
  ).toBe(false);
});

it("相同问题照搬原答、只替换物件或夹带旧物件都不能冒充新答复", () => {
  const [a, b] = writingPair();
  const prev = { clue: a, answer: "他把" + a + "拿来，递给船家。" };
  for (const answer of [
    prev.answer,
    b.slice(0, 1) + "\u200b" + b.slice(1) + "未原样交回",
    prev.answer.replace(a, b) + "\u200b！",
    b + "旁边还有" + a,
    b + "旁边还有" + a.replace("「", "　［"),
    prev.answer.replace(a, b) + b.slice(0, 1) + "\u200b" + b.slice(1),
    b
  ])
    expect(newAnswer(answer, b, prev)).toBe(false);
  expect(newAnswer("她解下小艇，举起" + b + "。", b, prev)).toBe(true);
});

const id = createUuidV7;
function fixture() {
  const chapter = id();
  const grant: CliStatus = {
    scope: "project",
    state: "active",
    allow: ["draft", "review_note"],
    title: "单元样本",
    chapter_id: chapter,
    grant_id: id(),
    project_id: id(),
    basis_id: id(),
    created_at: new Date().toISOString(),
    expires_at: new Date(Date.now() + 60000).toISOString(),
    materials: [{ kind: "draft", id: chapter, revision: 1 }]
  };
  const clue = "单元标记";
  const sheet = {
    question: task,
    basis_id: grant.basis_id,
    materials: grant.materials.map((m) => ({ ...m, text: original(clue) }))
  };
  const records: CliContributionReceipt[] = [];
  const sent: string[] = [];
  const t = {
    code: "",
    async send(input: object) {
      const next = await commands(
        lines(Readable.from([Buffer.from(JSON.stringify(input) + "\n")])),
        null
      ).next();
      if (next.done || !("op" in next.value)) throw new Error("指令不能解析");
      const cmd = next.value;
      sent.push(cmd.op);
      if (cmd.op === "context") return sheet;
      if (cmd.op === "submit") {
        const r: CliContributionReceipt = {
          source: "external_cli",
          kind: cmd.kind,
          chapter_id: chapter,
          project_id: grant.project_id,
          contribution_id: id(),
          operation_id: cmd.operation_id,
          basis_id: cmd.basis_id,
          created_at: new Date().toISOString()
        };
        records.push(r);
        return r;
      }
      if (cmd.op === "receipt") return records.find((r) => r.operation_id === cmd.operation_id);
      throw new Error("意外操作");
    }
  };
  const display: string[] = [];
  function run(rows: Iterable<string>) {
    const foreground: Foreground = {
      print(text) {
        display.push(text);
        return Promise.resolve();
      },
      basisId: id()
    };
    async function* issue() {
      for (const row of rows) yield await Promise.resolve(row);
    }
    return takeWriting({ foreground, stream: commands(issue(), foreground) }, t, grant, clue);
  }
  return { run, sent, records, sheet, display };
}

it("未重新读取原件、粘贴中断、取消及提前退出均不提交", async () => {
  for (const rows of [
    ["submit 候选稿 单元标记未读", "exit"],
    ["context", "submit 候选稿", "单元标记未确认"],
    ["context", "submit 候选稿", "单元标记未确认", "/取消", "exit"]
  ]) {
    const { run, sent } = fixture();
    await expect(run(rows)).rejects.toThrow("演练未完成");
    expect(sent).not.toContain("submit");
  }
});

it("只收到同一份回执两次无法完成，另一类要用自己的回执", async () => {
  for (const complete of [false, true]) {
    const { run, sent, records } = fixture();
    function* input() {
      yield "context";
      yield "submit 候选稿 单元标记甲";
      yield "submit 候选稿 单元标记乙";
      yield "submit 审阅意见 单元标记甲";
      yield "submit 审阅意见 单元标记甲！\u200b";
      yield "submit 审阅意见 单元标记丙";
      const [draft, note] = records;
      if (!draft || !note) throw new Error("未交回");
      yield "receipt " + id();
      yield "receipt " + draft.operation_id;
      yield "receipt " + draft.operation_id;
      if (complete) yield "receipt " + note.operation_id;
    }
    if (complete) await expect(run(input())).resolves.toHaveLength(2);
    else await expect(run(input())).rejects.toThrow("演练未完成");
    expect(sent).toEqual([
      "context",
      "submit",
      "submit",
      "receipt",
      "receipt",
      ...(complete ? ["receipt"] : [])
    ]);
  }
});

it("依据不同或返回额外原件时停止，不把不符内容打印到终端", async () => {
  for (const extra of [true, false]) {
    const { run, display, sheet, sent } = fixture();
    const first = sheet.materials[0];
    if (!first) throw new Error("夹具缺少原件");
    if (extra) sheet.materials.push({ ...first, id: id(), text: "未选资料" });
    else {
      sheet.basis_id = id();
      first.text = "未选资料";
    }
    await expect(run(["context"])).rejects.toThrow("原件与本次授权不符");
    expect(display.join("")).not.toContain("未选资料");
    expect(sent).toEqual(["context"]);
  }
});
