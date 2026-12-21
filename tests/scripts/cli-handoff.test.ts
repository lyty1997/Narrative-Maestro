/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：校核独立交接的最少输出、逐次授权和反例，不能用声明代替实际受托会话。
 */

import { expect, it } from "vitest";
import { sha256Hex } from "@narrative-maestro/core";
import { createUuidV7, type CliStatus, type CliHistory, type CliContext } from "@narrative-maestro/shared";
import { composeHandoff, verifyReturn, type Approved } from "../../scripts/e2e/cli-handoff.ts";

function fixture() {
  const id = createUuidV7;
  const chapter = id();
  const basis = id();
  const first = id();
  const question = "这次怎么回答？";
  const selected: CliHistory["messages"] = [
    {
      role: "user",
      content: "前一问",
      id: first,
      sequence: 3,
      source: "external_cli",
      executor: "codex",
      reply_to_message_id: null
    },
    {
      role: "director",
      content: "前一答",
      id: id(),
      sequence: 4,
      source: "external_cli",
      executor: "codex",
      reply_to_message_id: first
    }
  ];
  const pending = {
    turn_id: id(),
    client_message_id: id(),
    basis_id: basis,
    expected_revision: 4,
    content: question
  };
  const history: CliHistory = {
    messages: structuredClone(selected),
    conversation_revision: 4,
    pending_turn: pending
  };
  const grant: CliStatus = {
    scope: "project",
    grant_id: id(),
    project_id: id(),
    title: "授权样书",
    chapter_id: chapter,
    basis_id: basis,
    state: "active",
    allow: [],
    materials: [{ kind: "draft", id: chapter, revision: 7 }],
    created_at: new Date().toISOString(),
    expires_at: new Date(Date.now() + 60000).toISOString(),
    director_chat: true,
    history_message_ids: selected.map((m) => m.id),
    conversation_revision: 4,
    pending_turn_id: null
  };
  const auth: Approved = {
    grant,
    chapterTitle: "原章",
    original: "船票上的暗号",
    purpose: "不传递的授权说明",
    shared: selected
  };
  const now = { ...structuredClone(grant), pending_turn_id: pending.turn_id };
  const src: CliContext = {
    question: auth.purpose,
    materials: [{ kind: "draft", id: chapter, revision: 7, text: auth.original }],
    basis_id: basis
  };
  return { auth, now, src, history, question, make: () => composeHandoff(auth, now, src, history, question) };
}

it("交接只含出处、选中的原件和问答、本轮问题，不带账号、授权说明或标识", () => {
  const { make } = fixture();
  const { packet, digest } = make();
  expect(packet).toBe(
    [
      "作品出处 · 《授权样书》 · 原章 · 工作稿第7版",
      "船票上的暗号",
      "获准提问 · 前一问",
      "获准回答 · 外部助手 · Codex · 前一答",
      "本轮问题 · 这次怎么回答？"
    ].join("\n")
  );
  expect(digest).toBe(sha256Hex(packet));
});

it.each([
  ["antigravity", "外部助手 · Antigravity"],
  ["claude_code", "外部助手 · Claude Code"],
  ["codex_subagent", "外部助手 · Codex 子代理"],
  ["external_agent", "外部助手"]
] as const)("#522 交接保留原轮声明 %s，不能把其他客户端误标为子代理", (executor, name) => {
  const f = fixture();
  for (const m of [...f.auth.shared, ...f.history.messages]) m.executor = executor;
  expect(f.make().packet).toContain("获准回答 · " + name + " · 前一答");
});

it("授权范围变化、错稿、隐藏问答、多余材料以及问题换轮时均停止交接", () => {
  const cases: ((f: ReturnType<typeof fixture>) => void)[] = [
    (f) => {
      f.now.grant_id = createUuidV7();
    },
    (f) => {
      f.now.project_id = createUuidV7();
    },
    (f) => {
      f.now.history_message_ids = [];
    },
    (f) => {
      delete f.now.director_chat;
    },
    (f) => {
      f.now.pending_turn_id = createUuidV7();
    },
    (f) => {
      f.src.basis_id = createUuidV7();
    },
    (f) => {
      f.src.materials.push({ kind: "draft", text: "越界", id: createUuidV7(), revision: 1 });
    },
    (f) => {
      for (const m of f.src.materials) m.revision++;
    },
    (f) => {
      for (const m of f.src.materials) m.text = "别的稿件";
    },
    (f) => {
      for (const m of f.history.messages) m.content = "未获准的旧对话";
    },
    (f) => {
      f.history.conversation_revision += 2;
    },
    (f) => {
      f.history.pending_turn = null;
    },
    (f) => {
      if (f.history.pending_turn) f.history.pending_turn.content = "被替换的问题";
    }
  ];
  for (const change of cases) {
    const source = fixture();
    change(source);
    expect(source.make).toThrow("停止交接");
  }
});

it("两边同时误选历史时仍按初次授权裁决，不把旧问答当本次新增", () => {
  const f = fixture();
  f.auth.grant.history_message_ids = [];
  f.now.history_message_ids = [];
  expect(f.make).toThrow("停止交接");
  // 同样的两条记录在本轮授权以后写入时是允许的。
  f.auth.grant.conversation_revision = 2;
  expect(f.make().packet).toContain("前一答");
});

it("问题和工作稿里的终端控制字符不得混入交接原文", () => {
  const f = fixture();
  f.auth.original += "\u001b[2J";
  for (const m of f.src.materials) m.text = f.auth.original;
  expect(f.make).toThrow("停止交接");
});

it("不能只靠执行方标签、复用会话、串轮或篡改答复满足交接检查", () => {
  const first = fixture().make();
  const seen = new Set<string>();
  const answer = "本次输入";
  const proof = ["0123456789abcdef", first.digest, sha256Hex(answer)].join(" ");
  for (const tag of ["codex_subagent", "", proof + "00", proof.replace(first.digest, sha256Hex("其他"))])
    expect(() => verifyReturn(first, first, tag, answer, seen)).toThrow("对应交接");
  expect(() => verifyReturn(first, fixture().make(), proof, answer, seen)).toThrow("原轮已变化");
  expect(() => verifyReturn(first, first, proof, answer + "补", seen)).toThrow("对应交接");
  expect(seen.size).toBe(0);
  expect(verifyReturn(first, first, proof, answer, seen)).toBe("0123456789abcdef");
  expect(() => verifyReturn(first, first, proof, answer, seen)).toThrow("对应交接");
});
