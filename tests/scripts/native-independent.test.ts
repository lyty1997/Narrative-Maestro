/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：用真实的临时索引检验独立命令的边界、委托隔离、凭据竞争与提交查回。
 */

import { afterEach, expect, it, vi } from "vitest";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { Readable } from "node:stream";
import { createUuidV7 as uuid } from "@narrative-maestro/shared";
import { invocation, InvalidInput, parseAction } from "../../scripts/native/invocation.ts";
import { Delegation, clearRetired, LostSession } from "../../scripts/native/delegation.ts";
import { reserve, refused, confirm } from "../../scripts/native/journal.ts";
import { vaultEnvironment, vaultStage, verifiedStore } from "../../scripts/native/windows-vault.ts";
import { VaultUnavailable, type Vault } from "../../scripts/native/vault.ts";
import { EntryChanged } from "../../scripts/native/files.ts";
import { targets } from "../../scripts/native/targets.ts";
import { business } from "../../scripts/native/independent.ts";
import * as launch from "../../scripts/native/reminder-launch.ts";
import * as transport from "../../scripts/native/session.ts";
import { knownHost } from "../../scripts/native/ssh.ts";
import {
  client,
  windowsStore,
  notice,
  digest,
  receipt,
  encode,
  installPath,
  type Registration
} from "../../scripts/native/package.ts";
import { sampleDevice } from "./device-sample.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function isolated(entry_id = uuid()) {
  const root = mkdtempSync(join(tmpdir(), "nm-sessions-"));
  roots.push(root);
  const path = installPath(root, "1.0.0");
  mkdirSync(dirname(path));
  const row: Registration = {
    path,
    entry: { assistant: "antigravity", entry_id, target: { kind: "local", port: 3011 } },
    package: {
      version: "1.0.0",
      arch: "x64",
      platform: process.platform === "linux" ? "linux" : "win32",
      protocol: 2,
      files: { [client]: digest("程序"), [notice]: digest("说明") }
    }
  };
  const switched: Registration = { ...row, entry: { ...row.entry, target: { kind: "local", port: 3012 } } };
  const choose = (current: Registration) => {
    writeFileSync(join(root, receipt), encode(current));
  };
  choose(row);
  const slots = new Map<string, Buffer>();
  const vault: Vault = {
    put(key, proof) {
      slots.set(key, Buffer.from(proof));
    },
    get(key) {
      const value = slots.get(key);
      return value && Buffer.from(value);
    },
    drop(key) {
      slots.delete(key);
    }
  };
  const create = (registration = row) => {
    const ref = new Delegation(registration, uuid(), vault);
    ref.prepare(Buffer.alloc(32, 42));
    ref.paired(new Date(Date.now() + 600000).toISOString());
    return ref;
  };
  return { row, switched, choose, root, slots, vault, create };
}

it("单次帧保留原文，规范化公开编号，拒绝多帧、覆盖字段、错署名与夹带凭据", async () => {
  const run = (cmd: string, data: string | Buffer, jsonl = true) =>
    invocation(cmd.split(" "), jsonl, "antigravity", Readable.from([Buffer.from(data)]), false);
  const session_id = uuid();
  const content = {
    op: "submit",
    session_id,
    kind: "draft",
    operation_id: uuid(),
    basis_id: uuid(),
    text: '  第一页："🌂" :\\\n\r\n  '
  };
  const json = JSON.stringify(content);
  const { session_id: id, ...command } = content;
  expect(
    await run("submit draft", JSON.stringify({ ...content, session_id: id.toUpperCase() }) + "\r\n")
  ).toEqual({ session_id, command: { ...command, executor: "antigravity" } });
  expect(await run("context", id, false)).toEqual({ session_id, command: { op: "context" } });
  expect(await run("auth logout", id, false)).toMatchObject({ session_id, command: { op: "auth.logout" } });
  for (const cmd of ["renew challenge", "renew confirm", "auth renew"]) {
    await expect(run(cmd, id, false)).rejects.toBeInstanceOf(InvalidInput);
  }
  const status = { op: "status", session_id: id };
  expect(await run("auth status", JSON.stringify(status))).toEqual({
    session_id: id,
    command: { op: "status" }
  });
  await expect(run("auth status", JSON.stringify({ ...status, for_renewal: true }))).rejects.toBeInstanceOf(
    InvalidInput
  );
  for (const raw of [
    "",
    id,
    "\ufeff" + json,
    json + "\n\n",
    json + "\n" + json,
    Buffer.from([255]),
    '{"te\\u0078t":"另一页",' + json.slice(1),
    ...[
      { executor: "codex" },
      { proof: "外部输入" },
      { payload: {} },
      { entry_id: uuid() },
      { session_id: undefined },
      { kind: "discussion" },
      { op: "context" }
    ].map((fields) => JSON.stringify({ ...content, ...fields }))
  ]) {
    await expect(run("submit draft", raw)).rejects.toBeInstanceOf(InvalidInput);
  }
  for (const cmd of [
    "remote add",
    "submit",
    "submit draft 带参数",
    "submit discussion",
    "submit draft --jsonl",
    "connect",
    "auth status",
    "--version"
  ])
    await expect(run(cmd, json)).rejects.toBeInstanceOf(InvalidInput);
  await expect(run("auth status", Buffer.alloc(4 * 1024 * 1024 + 1, 32))).rejects.toMatchObject({
    large: true
  });
});

it("列举仅含已核对的当前入口目标，不返回连接材料", () => {
  const other = sampleDevice();
  const { entry_id, answer } = other;
  const { root, row } = isolated(entry_id);
  const put = (item: ReturnType<typeof sampleDevice>) => {
    const { device_id, writer_name: name, host, port, host_key, account } = item.answer.data;
    const dir = join(root, "devices", device_id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "request.json"), item.request.raw);
    writeFileSync(join(dir, "answer.json"), item.answer.raw);
    writeFileSync(
      join(dir, "known_hosts"),
      knownHost({ kind: "ssh", name, host, port, host_key, account, device_id })
    );
    return dir;
  };
  put(sampleDevice());
  expect(targets(row)).toHaveLength(1);
  const dir = put(other);
  expect(targets(row)).toEqual([
    { assistant: row.entry.assistant, name: "本机写作机", current: true },
    { assistant: row.entry.assistant, name: answer.data.writer_name, current: false }
  ]);
  writeFileSync(join(dir, "known_hosts"), "不匹配");
  expect(() => targets(row)).toThrow();
});

it("同一委托只有原号查回能越过未知提交，另一委托不可代查或重投", () => {
  const { create, root } = isolated();
  const a = create(),
    b = create();
  const op = {
    op: "submit",
    operation_id: uuid(),
    basis_id: uuid(),
    text: "从未写入索引的原稿",
    executor: "antigravity",
    kind: "draft"
  } as const;
  const receipt = { op: "receipt", operation_id: op.operation_id } as const;
  const busy = { error_code: "request.idempotency_in_progress" };
  expect(reserve(a, op)).toEqual(op);
  expect(reserve(a, op)).toEqual(busy);
  expect(reserve(a, { ...op, operation_id: uuid() })).toEqual(busy);
  expect(reserve(a, receipt)).toEqual(receipt);
  expect(reserve(b, receipt)).toEqual({ error_code: "cli.resource_not_found" });
  expect(reserve(b, op)).toEqual({ error_code: "cli.resource_not_found" });
  refused(a, op, { error_code: "system.dependency_unavailable" });
  expect(reserve(a, op)).toEqual(busy);
  refused(a, op, { error_code: "cli.scope_denied" });
  expect(reserve(a, op)).toEqual(op);
  const index = readFileSync(join(root, ".maestro-sessions", "checks"));
  expect(index.includes(op.text) || index.includes(Buffer.alloc(32, 42))).toBe(false);
});

it("旧进程清理不能删除新入口的有效凭据", () => {
  const { row, switched, choose, create, vault, slots } = isolated();
  choose(switched);
  const live = create(switched);
  expect(() => {
    clearRetired(row, false, vault);
  }).toThrow(EntryChanged);
  expect(slots.size).toBe(1);
  expect(live.restore().length).toBe(32);
});

it("从系统存储读取期间已退出，不能把迟到的凭据交给调用方", () => {
  const { vault, create, slots } = isolated();
  const ref = create();
  const get = vault.get.bind(vault);
  let fetched: Buffer | undefined;
  vault.get = (key) => {
    fetched = get(key);
    ref.forget();
    return fetched;
  };
  expect(() => ref.restore()).toThrow(LostSession);
  expect(fetched?.every((x) => x === 0)).toBe(true);
  expect(slots.size).toBe(0);
});

it("登录写入系统存储期间切换入口，迟到的写入可回收", () => {
  const { row, switched, choose, vault, slots } = isolated();
  const ref = new Delegation(row, uuid(), vault);
  const put = vault.put.bind(vault);
  vault.put = (key, proof) => {
    choose(switched);
    clearRetired(row, true, vault);
    put(key, proof);
  };
  try {
    expect(() => {
      ref.prepare(Buffer.alloc(32, 42));
    }).toThrow();
  } finally {
    ref.forget();
    expect(slots.size).toBe(0);
  }
});

it("批量清理首项存储故障时，切回原机也不能继承其余授权", () => {
  const { row, switched, choose, vault, create, slots } = isolated();
  const refs = [create(), create(), create()];
  const drop = vault.drop.bind(vault);
  vault.drop = () => {
    throw new VaultUnavailable();
  };
  choose(switched);
  expect(() => {
    clearRetired(row, true, vault);
  }).toThrow(VaultUnavailable);
  choose(row);
  vault.drop = drop;
  for (const ref of refs) expect(() => ref.restore()).toThrow(LostSession);
  clearRetired(row, false, vault);
  expect(slots.size).toBe(0);
});

it("分次协作可经本人网页活动跨过前台的时长限制，必须按服务端最新截止复核", () => {
  const { row, create, vault } = isolated();
  const ref = create();
  const binding = {
    session_id: ref.id,
    assistant: row.entry.assistant,
    device_name: "本机",
    mode: "independent"
  } as const;
  const status = {
    scope: "catalog",
    binding,
    expires_at: new Date(Date.now() + 3600000).toISOString()
  } as const;
  ref.check(status);
  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 10 * 3600000);
  try {
    clearRetired(row, false, vault);
    expect(ref.restore().length).toBe(32);
    ref.check({ ...status, expires_at: new Date(Date.now() + 900000).toISOString() });
    expect(() => {
      ref.check(status);
    }).toThrow(LostSession);
  } finally {
    clock.mockRestore();
  }
});

it("同一提交的默认主助手和显式同名主助手共用原回执，异文仍然冲突", () => {
  const { create } = isolated();
  const ref = create();
  const item = {
    op: "submit",
    session_id: ref.id,
    basis_id: uuid(),
    operation_id: uuid(),
    kind: "discussion",
    text: "下一段。"
  };
  const request = (extra: object) => {
    const parsed = parseAction(JSON.stringify({ ...item, ...extra }), "submit", "discussion", "antigravity");
    if (!("command" in parsed) || parsed.command.op !== "submit") throw new Error("未读出提交");
    return reserve(ref, parsed.command);
  };
  expect(request({})).toMatchObject({ op: "submit" });
  confirm(ref, {
    operation_id: item.operation_id,
    contribution_id: uuid(),
    basis_id: item.basis_id,
    kind: "discussion",
    chapter_id: null,
    executor: "antigravity",
    project_id: uuid(),
    created_at: new Date().toISOString(),
    source: "external_cli"
  });
  expect(request({ executor: "antigravity" })).toEqual({ op: "receipt", operation_id: item.operation_id });
  expect(request({ text: item.text + " " })).toEqual({ error_code: "request.idempotency_conflict" });
});

it("Windows 只运行随版本包固定的存储依赖，文件改写或出现额外配置都不能继续", () => {
  const env = vaultEnvironment();
  expect(env).toEqual({
    NODE_ENV: "production",
    SystemRoot: "C:\\Windows",
    WINDIR: "C:\\Windows",
    SystemDrive: "C:",
    PATH: "C:\\Windows\\System32"
  });
  const dir = mkdtempSync(join(tmpdir(), "nm-vault-"));
  try {
    const path = join(dir, windowsStore),
      expected = digest("固定组件");
    expect(() => verifiedStore(dir, expected)).toThrow();
    writeFileSync(path, "其他内容");
    expect(() => verifiedStore(dir, expected)).toThrow();
    writeFileSync(path, "固定组件");
    expect(verifiedStore(dir, expected)).toBe(path);
    writeFileSync(path + ".config", "其他设置");
    expect(() => verifiedStore(dir, expected)).toThrow();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  expect(new Set([21, 22, 23, 24, 25, 26, 27].map(vaultStage)).size).toBe(7);
  expect(vaultStage(290)).toBe("系统存储进程失败");
  expect(vaultStage(null)).toBe("系统存储进程中断");
});

it.each(["退出", "到期", "网页延长"])("独立提醒交接期间发生%s，不交付已失效的状态", async (reason) => {
  const { row, create } = isolated();
  const ref = create(),
    signal = new AbortController().signal;
  const now = Date.now();
  const active = {
    scope: "catalog",
    expires_at: new Date(now + 2500).toISOString(),
    binding: {
      session_id: ref.id,
      assistant: row.entry.assistant,
      device_name: "本人电脑",
      mode: "independent"
    }
  } as const;
  const later = { ...active, expires_at: new Date(now + 3600000).toISOString() };
  const invalid = { error_code: "cli.grant_invalid" } as const;
  const read = vi
    .spyOn(transport, "runAction")
    .mockResolvedValueOnce(active)
    .mockResolvedValue(reason === "网页延长" ? later : invalid);
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  const handoff = vi.spyOn(launch, "follow").mockImplementation(() => {
    if (reason === "退出") ref.forget();
    else clock.mockReturnValue(now + 2500);
    return Promise.resolve();
  });
  try {
    const result = business(
      ref,
      { registration: row, session_id: ref.id, secret: Buffer.alloc(32, 42), signal },
      { op: "status" }
    );
    if (reason === "退出") await expect(result).rejects.toBeInstanceOf(LostSession);
    else await expect(result).resolves.toEqual(reason === "网页延长" ? later : invalid);
    expect(read).toHaveBeenCalledTimes(reason === "退出" ? 1 : 2);
    expect(handoff).toHaveBeenCalledTimes(1);
  } finally {
    handoff.mockRestore();
    read.mockRestore();
    clock.mockRestore();
  }
});
