/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：用真实的临时索引检验独立命令的边界、委托隔离、凭据竞争与提交查回。
 */

import { afterEach, expect, it, vi } from "vitest";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  closeSync,
  existsSync,
  openSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { Readable } from "node:stream";
import { CliHistorySchema, createUuidV7 as uuid } from "@narrative-maestro/shared";
import { invocation, InvalidInput, parseAction } from "../../scripts/native/invocation.ts";
import { Delegation, clearRetired, LostSession, selectBook } from "../../scripts/native/delegation.ts";
import { dispatch } from "../../scripts/native/mcp.ts";
import { verifiedBooks } from "../../scripts/native/book-page.ts";
import { transaction } from "../../scripts/native/cache.ts";
import { reserve, refused, confirm, pendingPage } from "../../scripts/native/journal.ts";
import { vaultEnvironment, vaultStage, verifiedStore } from "../../scripts/native/windows-vault.ts";
import { vault as installedVault, VaultUnavailable, type Vault } from "../../scripts/native/vault.ts";
import { EntryChanged } from "../../scripts/native/files.ts";
import { targets } from "../../scripts/native/targets.ts";
import { business } from "../../scripts/native/independent.ts";
import { explain } from "../../scripts/maestro/display.ts";
import * as independent from "../../scripts/native/independent.ts";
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
  ownerOf,
  type Registration
} from "../../scripts/native/package.ts";
import { sampleDevice } from "./device-sample.ts";

const roots: string[] = [];
for (const signal of ["SIGTERM", "SIGINT"] as const)
  it.skipIf(process.platform === "win32")(
    "独立命令的" +
      (signal === "SIGTERM" ? "错误" : "正常") +
      "输出被堵住后，" +
      signal +
      " 不等待读端或重写错误",
    async () => {
      // exec 前填满匿名管道。保留读端但绝不消费，避免父进程预读或另一笔 Node 写干扰。
      const child = spawn(
        "python3",
        [
          "-c",
          `
import os, sys
reader, writer = os.pipe()
os.set_inheritable(reader, True)
os.dup2(writer, 1)
os.close(writer)
os.set_blocking(1, False)
try:
    while True:
        os.write(1, bytes(4096))
except BlockingIOError:
    pass
os.execv(sys.argv[1], sys.argv[1:])
  `,
          process.execPath,
          "--experimental-strip-types",
          "--input-type=module",
          "-e",
          `
    import { writeSync } from "node:fs";
    import { independent } from "./scripts/native/independent.ts";
    import { readRegistration } from "./scripts/native/files.ts";
    const json = process.argv[2] === "SIGTERM";
    const result = independent(readRegistration(process.argv[1]), json ? ["invalid"] : ["remote","list"], json);
    setTimeout(() => writeSync(2, process.listenerCount("SIGTERM") ? "ready" : "not blocked"), 100);
    process.exitCode = await result;
  `,
          isolated().root,
          signal
        ],
        { env: { NODE_ENV: "test", PATH: process.env["PATH"], NODE_NO_WARNINGS: "1" } }
      );
      const exited = once(child, "exit");
      const closed = once(child, "close");
      const timeout = setTimeout(() => {
        child.kill("SIGKILL");
      }, 5000);
      try {
        child.stderr.setEncoding("utf8");
        expect((await once(child.stderr, "data", { signal: AbortSignal.timeout(4000) }))[0]).toBe("ready");
        child.kill(signal);
        expect(await exited).toEqual([1, null]);
      } finally {
        child.stdout.resume();
        child.stderr.resume();
        await closed;
        clearTimeout(timeout);
      }
    },
    10000
  );

afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function isolated(entry_id = uuid()) {
  // 登记和委托归属都使用安装器选定的长路径，不能直接拼接 TEMP 别名。
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "nm-sessions-")));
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

it.runIf(process.platform === "linux")(
  "原生前台配对已受理但无法写出首帧，关闭连接并返回失败",
  async () => {
    const { choose, row, root } = isolated();
    let accepted = 0;
    const server = createServer((req, res) => {
      let text = "";
      req.setEncoding("utf8").on("data", (chunk: string) => {
        text += chunk;
      });
      req.on("end", () => {
        const frame: unknown = JSON.parse(text);
        if (
          !frame ||
          typeof frame !== "object" ||
          !("session_id" in frame) ||
          !("payload" in frame) ||
          !frame.payload ||
          typeof frame.payload !== "object" ||
          !("pair_code" in frame.payload)
        ) {
          res.destroy();
          return;
        }
        accepted++;
        const data = {
          session_id: frame.session_id,
          pair_code: frame.payload.pair_code,
          pending_until: new Date(Date.now() + 60000).toISOString()
        };
        res.writeHead(201, { "content-type": "application/json" });
        res.end(JSON.stringify({ data, meta: { trace_id: uuid(), request_id: uuid() } }));
      });
    });
    const full = openSync("/dev/full", "w");
    try {
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("缺少模拟服务");
      choose({ ...row, entry: { ...row.entry, target: { kind: "local", port: address.port } } });
      const child = spawn(
        process.execPath,
        [
          "--experimental-strip-types",
          "--input-type=module",
          "-e",
          `
        import { foreground } from "./scripts/native/foreground.ts";
        import { readRegistration } from "./scripts/native/files.ts";
        process.exitCode = await foreground(readRegistration(process.argv[1]), true);
      `,
          root
        ],
        {
          stdio: ["pipe", full, "pipe"],
          timeout: 7000,
          killSignal: "SIGKILL",
          env: { NODE_ENV: "test", NODE_NO_WARNINGS: "1" }
        }
      );
      let errors = "";
      child.stderr?.setEncoding("utf8").on("data", (text: string) => {
        errors += text;
      });
      expect(await once(child, "close")).toEqual([1, null]);
      expect(errors).toBe("");
      expect(accepted).toBe(1);
    } finally {
      closeSync(full);
      if (server.listening) {
        const closed = once(server, "close");
        server.close();
        server.closeAllConnections();
        await closed;
      }
    }
  },
  10000
);

it.each(["project.list", "project.search", "director.history"] as const)(
  "分次中文 %s 的下一页游标能原样传回同一命令",
  async (op) => {
    const session_id = uuid();
    const query = { op, session_id, ...(op === "project.search" && { q: "渡口" }) };
    const cursor = "aB01-_x";
    const id = uuid();
    const origin = { source: "platform", executor: null };
    const result =
      op === "director.history"
        ? CliHistorySchema.parse({
            conversation_revision: 4,
            pending_turn: null,
            messages: [
              { ...origin, id, sequence: 3, role: "user", reply_to_message_id: null, content: "在哪？" },
              {
                ...origin,
                id: uuid(),
                sequence: 4,
                role: "director",
                reply_to_message_id: id,
                content: "渡口。"
              }
            ]
          })
        : {
            items: Array.from({ length: 20 }, (_, i) => ({
              project_id: uuid(),
              title: "渡口" + String(i),
              updated_at: new Date().toISOString()
            }))
          };
    const display = (next_cursor: string | null) => explain({ ...result, next_cursor }, op, "independent");
    const match = /"cursor":"([A-Za-z0-9_-]+)"/u.exec(display(cursor));
    expect(match?.[1]).toBe(cursor);
    expect(display(null)).not.toContain('"cursor"');
    const line = JSON.stringify({ ...query, cursor: match?.[1] });
    expect(
      await invocation(op.split("."), false, "antigravity", Readable.from([Buffer.from(line)]), false)
    ).toEqual({
      session_id,
      command: { op, cursor, ...(op === "project.search" && { q: "渡口" }) }
    });
  }
);

it("v3 不补默认助手，允许逐条自报。作用域解析只选择当前配置，编号和选书互斥", () => {
  const session_id = uuid(),
    project_id = uuid();
  const payload = { op: "submit", kind: "discussion", basis_id: uuid(), operation_id: uuid(), text: "意见" };
  const read = (fields: object) =>
    parseAction(
      JSON.stringify({ ...payload, ...fields }),
      "submit",
      "discussion",
      "antigravity",
      true,
      (id) => {
        expect(id).toBe(project_id);
        return session_id;
      }
    );
  expect(read({ session_id })).toStrictEqual({ session_id, command: payload });
  expect(read({ scope: "project", project_id, executor: "codex" })).toMatchObject({
    session_id,
    command: { executor: "codex" }
  });
  for (const extra of [
    { tenant_id: uuid() },
    { scope: "project", project_id },
    { executor: "unknown" },
    { user_id: uuid() },
    { device_id: uuid() }
  ])
    expect(() => read({ session_id, ...extra })).toThrow();
});
it("v3 按书和按委托生成同一业务命令，只有作品详情保留作品编号", async () => {
  const session_id = uuid();
  const project_id = uuid();
  const select = vi.fn((book: string) => {
    expect(book).toBe(project_id);
    return Promise.resolve(session_id);
  });
  const read = (cmd: string, fields: object) =>
    invocation(
      cmd.split(" "),
      true,
      "antigravity",
      Readable.from([Buffer.from(JSON.stringify(fields) + "\n")]),
      false,
      true,
      select
    );
  const commands = [
    ["project show", { op: "project.show", project_id }],
    ["project list", { op: "project.list" }],
    ["project search", { op: "project.search", q: "渡口" }],
    ["context", { op: "context" }],
    ["auth status", { op: "status" }],
    ["receipt", { op: "receipt", operation_id: uuid() }],
    ["auth logout", { op: "auth.logout", operation_id: uuid() }]
  ] as const;
  for (const [cmd, command] of commands) {
    const direct = await read(cmd, { session_id, ...command });
    expect(direct).toStrictEqual({ session_id, command });
    await expect(
      read(cmd, { ...command, scope: "project", project_id: project_id.toUpperCase() })
    ).resolves.toStrictEqual(direct);
  }
  expect(select).toHaveBeenCalledTimes(commands.length);
  select.mockClear();
  for (const extra of [
    {},
    { project_id: "bad" },
    { session_id, project_id },
    { project_id, tenant_id: uuid() }
  ]) {
    await expect(
      read("project show", { op: "project.show", scope: "project", ...extra })
    ).rejects.toBeInstanceOf(InvalidInput);
  }
  await expect(read("context", { op: "context", session_id, project_id })).rejects.toBeInstanceOf(
    InvalidInput
  );
  expect(select).not.toHaveBeenCalled();
});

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

function sharedFixture() {
  const { entry_id, answer, request } = sampleDevice(undefined, true);
  const { root, row, create, choose, vault, slots } = isolated(entry_id);
  const { device_id, writer_name: name, host, port, host_key, account } = answer.data;
  const target = { kind: "ssh" as const, name, host, port, host_key, account, device_id };
  const current = { ...row, entry: { ...row.entry, target } };
  const dir = join(root, "devices", device_id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "request.json"), request.raw);
  choose(current);
  return { current, create, name, vault, slots };
}

function testStorage(vault: Vault) {
  vi.spyOn(installedVault, "get").mockImplementation(vault.get.bind(vault));
  vi.spyOn(installedVault, "drop").mockImplementation(vault.drop.bind(vault));
}

function onlineFixture() {
  const f = sharedFixture();
  const { current, create, vault, name } = f;
  testStorage(vault);
  vi.spyOn(transport, "single").mockImplementation((session, send) => send(session));
  const server = Date.now();
  const project_id = uuid();
  const make = () => {
    const ref = create(current);
    const active = {
      state: "active" as const,
      scope: "project" as const,
      project_id,
      title: "样书",
      grant_id: uuid(),
      chapter_id: uuid(),
      basis_id: uuid(),
      created_at: new Date(server - 60000).toISOString(),
      expires_at: new Date(server + 5000).toISOString(),
      materials: [],
      allow: ["draft" as const],
      binding: {
        sharing: "device" as const,
        session_id: ref.id,
        device_name: name,
        mode: "independent" as const
      }
    };
    ref.check(active);
    return { ref, active };
  };
  const { ref, active } = make();
  const op = {
    op: "submit" as const,
    operation_id: uuid(),
    basis_id: active.basis_id,
    kind: "draft" as const,
    text: "未明"
  };
  const receipt = {
    operation_id: op.operation_id,
    contribution_id: uuid(),
    kind: op.kind,
    source: "external_cli" as const,
    basis_id: active.basis_id,
    project_id,
    chapter_id: active.chapter_id,
    created_at: new Date(server).toISOString()
  };
  const denied = { error_code: "cli.grant_invalid" as const };
  const run = (command: Parameters<typeof business>[2]) =>
    independent.resume(current, { session_id: ref.id, command }, AbortSignal.timeout(4000));
  return { ...f, ref, active, server, project_id, make, run, op, receipt, denied };
}

it.each(["撤权", "断线", "截止", "换依据", "延期", "新委托"] as const)(
  "慢一天时取材交付前再次核实原授权与范围 %s",
  async (mode) => {
    const { ref, active, server, run, denied, make, slots } = onlineFixture();
    const now = vi.spyOn(Date, "now").mockReturnValue(server - 86400000);
    let at = server;
    const context = { question: "虚构", materials: [], basis_id: active.basis_id };
    const send = vi.spyOn(transport, "runAction").mockImplementation((session, cmd) => {
      expect(session.session_id).toBe(ref.id);
      if (cmd.op === "context") {
        at += 5010;
        now.mockReturnValue(at - 86400000);
        if (mode === "新委托") make();
        return Promise.resolve(context);
      }
      expect(cmd.op).toBe("status");
      if (at === server) return Promise.resolve(active);
      if (mode === "断线") return Promise.reject(new Error("断线"));
      if (mode === "新委托") return Promise.resolve(active);
      if (mode === "换依据") return Promise.resolve({ ...active, basis_id: uuid() });
      if (mode === "延期")
        return Promise.resolve({ ...active, expires_at: new Date(at + 300000).toISOString() });
      return Promise.resolve(denied);
    });
    const result = run({ op: "context" });
    if (mode === "断线") await expect(result).rejects.toThrow("断线");
    else await expect(result).resolves.toEqual(mode === "延期" ? context : denied);
    expect(send.mock.calls.map(([, command]) => command.op)).toEqual(["status", "context", "status"]);
    expect(slots.size).toBe(mode === "新委托" ? 2 : mode === "截止" || mode === "撤权" ? 0 : 1);
  }
);

it.each(["断线", "撤权", "换范围", "新委托"] as const)(
  "回执送达后复核%s，保留原号且不能跨委托结清",
  async (mode) => {
    const { ref, active, op, receipt, run, denied, make, slots } = onlineFixture();
    let issued = false,
      recover = false;
    const read = vi.spyOn(transport, "runAction").mockImplementation((session, cmd) => {
      expect(session.session_id).toBe(ref.id);
      if (cmd.op === "submit") {
        expect(issued).toBe(false);
        issued = true;
        return Promise.resolve(receipt);
      }
      if (cmd.op === "receipt") {
        expect(cmd.operation_id).toBe(op.operation_id);
        return Promise.resolve(receipt);
      }
      expect(cmd.op).toBe("status");
      if (!issued || recover) return Promise.resolve(active);
      if (mode === "断线") return Promise.reject(new Error("断线"));
      if (mode === "换范围") return Promise.resolve({ ...active, allow: [] });
      if (mode === "新委托") {
        make();
        return Promise.resolve(active);
      }
      return Promise.resolve(denied);
    });
    if (mode === "断线") await expect(run(op)).rejects.toThrow("断线");
    else await expect(run(op)).resolves.toEqual(denied);
    expect(pendingPage(ref).pending_operations).toEqual([op.operation_id]);
    expect(slots.size).toBe(mode === "新委托" ? 2 : 1);
    if (mode === "断线") {
      recover = true;
      expect(await run(op)).toEqual(receipt);
      expect(read.mock.calls.map(([, cmd]) => cmd.op)).toEqual([
        "status",
        "submit",
        "status",
        "status",
        "receipt",
        "status"
      ]);
      expect(pendingPage(ref).pending_operations).toEqual([]);
    } else if (mode === "撤权") {
      expect(() => {
        ref.check(active);
      }).toThrow(LostSession);
      expect(() => {
        confirm(ref, receipt);
      }).toThrow(LostSession);
      expect(reserve(make().ref, op)).toEqual({ error_code: "cli.resource_not_found" });
    }
  }
);

it("复核期间另一进程已确认延长，迟到的失权响应不能删除新凭据", async () => {
  const { ref, active, server, run, denied, slots } = onlineFixture();
  const next = { ...active, expires_at: new Date(server + 300000).toISOString() };
  vi.spyOn(transport, "runAction")
    .mockImplementationOnce(() => {
      ref.check(next);
      return Promise.resolve(denied);
    })
    .mockResolvedValue(next);
  expect(await run({ op: "status" })).toEqual(denied);
  expect(slots.size).toBe(1);
  expect(await run({ op: "status" })).toEqual(next);
});

it.each(["旧截止", "旧待批", "换发"])("MCP 拼接待查操作时拒绝%s的过时状态", async (reason) => {
  const { current, ref, server, active, make, denied } = onlineFixture();
  const pending = { state: "pending" as const, pending_until: new Date(server + 300000).toISOString() };
  vi.spyOn(independent, "resume").mockImplementation(() => {
    if (reason === "换发") make();
    else if (reason === "旧截止") ref.check({ ...active, expires_at: pending.pending_until });
    return Promise.resolve(reason === "旧待批" ? pending : active);
  });
  await expect(
    dispatch(current)("status", { session_id: ref.id }, AbortSignal.timeout(3000))
  ).resolves.toEqual(denied);
});

it("1970 年前的本机时间不影响建立和读取委托", () => {
  const { create } = isolated();
  vi.spyOn(Date, "now").mockReturnValue(-86400000);
  expect(create().restore()).toHaveLength(32);
});

it("创建失败只清理当前尝试，不能清除已有同号凭据", () => {
  const { row, create, vault, slots } = isolated();
  const original = create();
  const conflict = new Delegation(row, original.id, vault);
  expect(() => {
    conflict.prepare(Buffer.alloc(32, 56));
  }).toThrow(LostSession);
  expect(slots.size).toBe(1);
  expect(original.restore()).toEqual(Buffer.alloc(32, 42));
});

it("卸载旧版中断的委托不新建创建锁文件", () => {
  const { root, row, vault } = isolated();
  const owner = join(root, ".maestro-sessions", "owner");
  transaction(row, (local) => {
    local.put(uuid(), { owner: ownerOf(row), created: 0, pending: null, closing: false });
  });
  expect(existsSync(owner)).toBe(false);
  clearRetired(row, true, vault);
  expect(transaction(row, (local) => local.sessions(), false)).toEqual([]);
  expect(existsSync(owner)).toBe(false);
});

it("中断的创建可回收，跳时和并行清理不会擦除仍在创建的委托", async () => {
  const { row, root, vault, slots } = isolated();
  const id = uuid();
  // 模拟 login 等待写作机答复，回调必须持有将要完成的委托。只让子进程存活
  // 不能阻止 GC 提前释放 SQLite 锁。先触发一次回收，再让父进程检查并模拟崩溃。
  const child = spawn(
    process.execPath,
    [
      "--experimental-strip-types",
      "--input-type=module",
      "--expose-gc",
      "-e",
      `
    import {readRegistration} from "./scripts/native/files.ts";
    import {Delegation} from "./scripts/native/delegation.ts";
    const ref=new Delegation(readRegistration(process.argv[1]),process.argv[2],{put(){}});
    ref.prepare(Buffer.alloc(32,42));
    process.stdin.once("data",()=>ref.paired(new Date().toISOString()));
    setImmediate(()=>{
      global.gc();
      setImmediate(()=>process.stdout.write("ready"));
    });
  `,
      root,
      id
    ],
    { env: { NODE_ENV: "test", PATH: process.env["PATH"], NODE_NO_WARNINGS: "1" } }
  );
  const close = once(child, "close");
  const clock = vi.spyOn(Date, "now");
  const ids = () => transaction(row, (local) => local.sessions(), false);
  const other = new Delegation(row, uuid(), vault);
  try {
    child.stdout.setEncoding("utf8");
    child.stderr.resume();
    expect((await once(child.stdout, "data", { signal: AbortSignal.timeout(8000) }))[0]).toBe("ready");
    other.prepare(Buffer.alloc(32, 42));
    clock.mockReturnValue(Date.now() + 86400000);
    clearRetired(row, false, vault);
    expect(new Set(ids())).toEqual(new Set([id, other.id]));
    other.paired(new Date().toISOString());
    clearRetired(row, false, vault);
    expect([child.exitCode, child.signalCode]).toEqual([null, null]);
    expect(ids()).toContain(id);
  } finally {
    child.kill("SIGKILL");
    await close;
  }
  expect([child.exitCode, child.signalCode]).toEqual([null, "SIGKILL"]);
  clock.mockReturnValue(-86400000);
  const drop = vi.spyOn(vault, "drop");
  clearRetired(row, false, vault);
  expect(drop).toHaveBeenCalledTimes(1);
  expect(ids()).toEqual([other.id]);
  expect(slots.size).toBe(1);
  expect(other.restore()).toHaveLength(32);
}, 15000);

function unobservedBook() {
  const f = onlineFixture();
  const { ref, current, vault, active, project_id } = f;
  ref.forget();
  const signal = AbortSignal.timeout(5000);
  vi.spyOn(installedVault, "put").mockImplementation(vault.put.bind(vault));
  const pending = { state: "pending" as const, pending_until: new Date(Date.now() + 600_000).toISOString() };
  vi.spyOn(transport, "begin").mockImplementation(({ session_id }) =>
    Promise.resolve({
      session_id,
      pair_code: "z".repeat(43),
      pending_until: pending.pending_until
    })
  );
  const request = async (project?: string) => {
    const response = await dispatch(current)(
      "request_access",
      { scope: "project", ...(project && { project_id: project }) },
      signal
    );
    if (!response || typeof response !== "object" || !("session_id" in response)) throw Error("未登记");
    const id = String(response.session_id);
    return { ...active, binding: { ...active.binding, session_id: id } };
  };
  return { ...f, signal, pending, request, project_id };
}

it.each(["status", "project_show", "project_list", "project_search", "CLI", "托盘"] as const)(
  "原助手申请指定作品后关闭，批准后由新入口直接恢复 %s",
  async (entry) => {
    const { current, project_id, signal, request } = unobservedBook();
    const active = await request(project_id);
    const id = active.binding.session_id;
    const online = vi.spyOn(transport, "runAction").mockImplementation((s, c) => {
      expect([s.session_id, c.op]).toEqual([id, "status"]);
      return Promise.resolve(active);
    });
    const show = { project_id, title: active.title };
    const call = dispatch(current);
    if (entry === "托盘") expect(await verifiedBooks(current, signal)).toEqual([active]);
    else if (entry === "CLI") expect(await independent.resolveBook(current, project_id, signal)).toBe(id);
    else if (entry === "status")
      expect(await call(entry, { scope: "project", project_id }, signal)).toMatchObject({ status: active });
    else if (entry === "project_show") expect(await call(entry, { project_id }, signal)).toEqual(show);
    else
      expect(await call(entry, entry === "project_search" ? { q: active.title } : {}, signal)).toEqual({
        items: [show],
        next_cursor: null
      });
    expect(online).toHaveBeenCalled();
    expect(selectBook(current, project_id)).toBe(id);
  }
);

it("不能用待批替换现有委托，也不按其他作品或通用申请试探", async () => {
  const { current, project_id, pending, request, signal, denied, slots } = unobservedBook();
  const approved = await request(project_id);
  const waiting = await request(project_id);
  const other = await request(uuid());
  await request();
  const online = vi.spyOn(transport, "runAction").mockImplementation((s, c) => {
    expect(c.op).toBe("status");
    if (s.session_id === approved.binding.session_id) return Promise.resolve(approved);
    expect(s.session_id).toBe(waiting.binding.session_id);
    return Promise.resolve(pending);
  });
  const call = dispatch(current);
  expect(await call("project_show", { project_id: uuid() }, signal)).toEqual(denied);
  expect(online).not.toHaveBeenCalled();
  expect(await call("project_show", { project_id }, signal)).toEqual({ project_id, title: approved.title });
  expect(await call("status", { session_id: waiting.binding.session_id }, signal)).toMatchObject({
    status: pending
  });
  online.mockImplementation((s) =>
    Promise.resolve(
      s.session_id === approved.binding.session_id
        ? approved
        : s.session_id === waiting.binding.session_id
          ? waiting
          : other
    )
  );
  expect(await call("project_show", { project_id }, signal)).toEqual(denied);
  expect(slots.size).toBe(4);
});

it.each(["context", "project_list", "project_show"] as const)(
  "核对待批期间换发，不能把原调用转给后来加入的委托 %s",
  async (entry) => {
    const { current, project_id, signal, request, make, pending, denied } = unobservedBook();
    const first = make();
    const waiting = await request(project_id);
    let next: ReturnType<typeof make> | undefined;
    const sent: string[] = [];
    vi.spyOn(transport, "runAction").mockImplementation((s, cmd) => {
      if (s.session_id === waiting.binding.session_id) {
        if (!next) {
          first.ref.forget();
          next = make();
        }
        return Promise.resolve(pending);
      }
      const actual = next ?? first;
      if (cmd.op === "context") {
        sent.push(s.session_id);
        return Promise.resolve({ question: "虚构", materials: [], basis_id: actual.active.basis_id });
      }
      return Promise.resolve(actual.active);
    });
    const call = dispatch(current);
    const result = await call(entry, entry === "project_list" ? {} : { project_id }, signal);
    expect(next).toBeDefined();
    expect({ sent, result }).toEqual({ sent: [], result: denied });
    expect(await call("context", { project_id }, signal)).toMatchObject({ basis_id: next?.active.basis_id });
    expect(sent).toEqual([next?.ref.id]);
  }
);

it.each(["status", "project_list"] as const)(
  "同一调用只核对一次同书待批，显式委托不探测其他申请 %s",
  async (entry) => {
    const { current, project_id, signal, request, make, pending } = unobservedBook();
    const approved = make();
    const waiting = await request(project_id);
    let probes = 0;
    vi.spyOn(transport, "runAction").mockImplementation((s) => {
      if (s.session_id === approved.ref.id) return Promise.resolve(approved.active);
      expect(s.session_id).toBe(waiting.binding.session_id);
      probes++;
      return Promise.resolve(pending);
    });
    const call = dispatch(current);
    const result = await call(entry, entry === "status" ? { scope: "project", project_id } : {}, signal);
    expect(result).toMatchObject(
      entry === "status" ? { status: approved.active } : { items: [{ project_id }] }
    );
    expect(probes).toBe(1);
    expect(await call("status", { session_id: approved.ref.id }, signal)).toMatchObject({
      status: approved.active
    });
    expect(probes).toBe(1);
  }
);

it.each(["错书", "错委托", "断线", "撤销", "待批", "新批准后迟到拒绝"] as const)(
  "按申请恢复必须在线核实绑定 %s",
  async (mode) => {
    const { current, project_id, signal, request, pending, denied, slots, vault } = unobservedBook();
    const active = await request(project_id);
    const ref = new Delegation(current, active.binding.session_id, vault);
    const server = vi.spyOn(transport, "runAction").mockImplementation((s, c) => {
      expect([s.session_id, c.op]).toEqual([ref.id, "status"]);
      if (mode === "断线") throw Error("不可用");
      if (mode === "待批") return Promise.resolve(pending);
      if (mode === "错书") return Promise.resolve({ ...active, project_id: uuid() });
      if (mode === "错委托")
        return Promise.resolve({ ...active, binding: { ...active.binding, session_id: uuid() } });
      if (mode === "新批准后迟到拒绝") ref.check(active);
      return Promise.resolve(denied);
    });
    const call = dispatch(current);
    const read = call("context", { project_id }, signal);
    if (mode === "断线") await expect(read).rejects.toThrow("不可用");
    else await expect(read).resolves.toEqual(denied);
    expect(server).toHaveBeenCalledTimes(1);
    expect(slots.size).toBe(mode === "撤销" ? 0 : 1);
    if (mode === "新批准后迟到拒绝") expect(selectBook(current, project_id)).toBe(ref.id);
    else expect(() => selectBook(current, project_id)).toThrow(LostSession);
    if (mode === "待批")
      expect(await call("project_list", {}, signal)).toEqual({ items: [], next_cursor: null });
    if (mode === "断线" || mode === "待批") {
      server.mockResolvedValue(active);
      expect(await call("project_show", { project_id }, signal)).toEqual({ project_id, title: active.title });
    }
  }
);

it("通用申请不能自动试探，撤下选书索引的待查委托不能恢复", async () => {
  const { current, request, project_id, vault, op, denied, signal, slots } = unobservedBook();
  await request();
  const active = await request(project_id);
  const ref = new Delegation(current, active.binding.session_id, vault);
  ref.check(active);
  reserve(ref, op);
  ref.retire(ref.current((_local, row) => row));
  const server = vi.spyOn(transport, "runAction");
  const call = dispatch(current);
  expect(await call("project_list", {}, signal)).toEqual({ items: [], next_cursor: null });
  expect(await call("project_show", { project_id }, signal)).toEqual(denied);
  expect(server).not.toHaveBeenCalled();
  expect(slots.size).toBe(2);
  expect(pendingPage(ref).pending_operations).toEqual([op.operation_id]);
});

it.each(["原先", "反序"] as const)("同书换发后 CLI、MCP 和管理窗口一致，仅退出失效委托 %s", async (order) => {
  const { current, project_id, active, ref, make, denied, slots } = onlineFixture();
  const newer = make();
  const survivor = order === "原先" ? newer : { ref, active };
  const gone = order === "原先" ? ref : newer.ref;
  vi.spyOn(transport, "runAction").mockImplementation((s, c) => {
    expect(c.op).toBe("status");
    return Promise.resolve(s.session_id === survivor.ref.id ? survivor.active : denied);
  });
  const signal = AbortSignal.timeout(5000);
  const tray = () => verifiedBooks(current, signal);
  const mcp = () => dispatch(current)("project_list", {}, signal);
  const cli = () =>
    invocation(
      ["auth", "status"],
      true,
      current.entry.assistant,
      Readable.from([Buffer.from(JSON.stringify({ op: "status", scope: "project", project_id }))]),
      false,
      true,
      (scope) => independent.resolveBook(current, scope, signal)
    );
  if (order === "反序") expect(await tray()).toEqual([survivor.active]);
  expect(await cli()).toEqual({ session_id: survivor.ref.id, command: { op: "status" } });
  expect(await mcp()).toEqual({ items: [{ project_id, title: active.title }], next_cursor: null });
  expect(await tray()).toEqual([survivor.active]);
  expect(slots.size).toBe(1);
  expect(() => gone.restore()).toThrow(LostSession);
});

it.each([310000, -86400000, 2 * 86400000])(
  "客户端偏移 %i 和跳时不改变写作机确认的待批与授权",
  async (offset) => {
    const { row, vault, slots } = isolated();
    testStorage(vault);
    const server = Date.now(),
      id = uuid(),
      until = new Date(server + 300000).toISOString();
    const ref = new Delegation(row, id, vault);
    ref.prepare(Buffer.alloc(32, 42));
    ref.paired(until);
    const pending = { state: "pending", pending_until: until } as const;
    const active = {
      scope: "catalog",
      expires_at: until,
      binding: { session_id: id, assistant: row.entry.assistant, mode: "independent", device_name: "测试" }
    } as const;
    const clock = vi.spyOn(Date, "now").mockReturnValue(server + offset);
    const read = vi.spyOn(transport, "runAction").mockResolvedValueOnce(pending).mockResolvedValue(active);
    const probe = () =>
      independent.resume(row, { session_id: id, command: { op: "status" } }, AbortSignal.timeout(3000));
    await expect(probe()).resolves.toEqual(pending);
    for (const d of [offset, -offset, 0]) {
      clock.mockReturnValue(server + d);
      await expect(probe()).resolves.toEqual(active);
      expect(slots.size).toBe(1);
    }
    clock.mockReturnValue(server - 86400000);
    read.mockResolvedValue({ error_code: "cli.grant_invalid" });
    await expect(probe()).resolves.toEqual({ error_code: "cli.grant_invalid" });
    expect(slots.size).toBe(0);
  }
);

it.each(["断线", "同书两份有效", "换发", "待查"] as const)(
  "同一设备按书复核 %s，不按本机创建顺序猜测",
  async (scenario) => {
    const { current, create, vault, name, slots } = sharedFixture();
    testStorage(vault);
    vi.spyOn(transport, "single").mockImplementation((session, send) => send(session));
    const project_id = uuid();
    const signal = AbortSignal.timeout(5000);
    const call = dispatch(current);
    const state = (id: string) => ({
      state: "active" as const,
      scope: "project" as const,
      project_id,
      title: "样书",
      grant_id: uuid(),
      chapter_id: uuid(),
      basis_id: uuid(),
      created_at: new Date().toISOString(),
      expires_at: new Date(Date.now() + 300000).toISOString(),
      materials: [],
      allow: [],
      binding: { sharing: "device" as const, session_id: id, device_name: name, mode: "independent" as const }
    });
    const old = create(current),
      next = create(current);
    const previous = state(old.id),
      active = state(next.id);
    old.check(previous);
    const op = {
      op: "submit" as const,
      operation_id: uuid(),
      basis_id: previous.basis_id,
      kind: "draft" as const,
      text: "未明"
    };
    if (scenario === "待查") reserve(old, op);
    next.check(active);
    const online = vi.spyOn(transport, "runAction").mockImplementation((session, action) => {
      if (action.op !== "status") throw Error("禁止转投");
      if (session.session_id === next.id) return Promise.resolve(active);
      if (scenario === "断线") throw Error("连接中断");
      return Promise.resolve(
        scenario === "同书两份有效" ? previous : { error_code: "cli.grant_invalid" as const }
      );
    });
    const result = call("project_show", { project_id }, signal);
    if (scenario === "断线") await expect(result).rejects.toThrow("连接中断");
    else if (scenario === "同书两份有效") {
      await expect(result).resolves.toEqual({ error_code: "cli.grant_invalid" });
      await expect(call("project_list", {}, signal)).resolves.toEqual({ error_code: "cli.grant_invalid" });
      await expect(verifiedBooks(current, signal)).rejects.toBeInstanceOf(LostSession);
      await expect(independent.resolveBook(current, project_id, signal)).rejects.toBeInstanceOf(LostSession);
    } else {
      await expect(result).resolves.toEqual({ project_id, title: "样书" });
      expect(selectBook(current, project_id)).toBe(next.id);
      expect(() => {
        old.check(previous);
      }).toThrow(LostSession);
      if (scenario === "待查") {
        expect(reserve(next, op)).toEqual({ error_code: "cli.resource_not_found" });
        expect(pendingPage(old).pending_operations).toEqual([op.operation_id]);
      }
    }
    expect(slots.size).toBe(scenario === "换发" ? 1 : 2);
    expect(online).toHaveBeenCalled();
  }
);

it("v3 仅列在线确认的同名书，失效的原授权和第三本书均不可读", async () => {
  const { current, create, name, vault } = sharedFixture();
  const a = uuid(),
    b = uuid();
  const confirmed = new Map<string, Parameters<Delegation["check"]>[0]>();
  for (const project_id of [a, b]) {
    const ref = create(current);
    const active: Parameters<Delegation["check"]>[0] = {
      state: "active",
      scope: "project",
      project_id,
      title: "虚构同名书",
      grant_id: uuid(),
      chapter_id: uuid(),
      basis_id: uuid(),
      created_at: new Date().toISOString(),
      expires_at: new Date(Date.now() + 600000).toISOString(),
      materials: [],
      allow: ["draft"],
      binding: { sharing: "device", session_id: ref.id, device_name: name, mode: "independent" }
    };
    ref.check(active);
    confirmed.set(ref.id, active);
    expect(selectBook(current, project_id)).toBe(ref.id);
  }
  expect(selectBook(current, a)).not.toBe(selectBook(current, b));
  const call = dispatch(current);
  const signal = new AbortController().signal;
  const denied = { error_code: "cli.grant_invalid" } as const;
  const online = vi.spyOn(independent, "resume").mockImplementation((_row, { session_id, command }) => {
    expect(command.op).toBe("status");
    if (!confirmed.has(session_id)) new Delegation(current, session_id, vault).forget();
    return Promise.resolve(confirmed.get(session_id) ?? denied);
  });
  const first = { project_id: a, title: "虚构同名书" },
    second = { project_id: b, title: "虚构同名书" };
  const listed = await call("project_list", {}, signal);
  expect([
    { items: [first, second], next_cursor: null },
    { items: [second, first], next_cursor: null }
  ]).toContainEqual(listed);
  expect(online).toHaveBeenCalledTimes(2);
  await expect(call("project_show", { project_id: a }, signal)).resolves.toEqual(first);
  confirmed.delete(selectBook(current, a));
  await expect(call("project_list", {}, signal)).resolves.toEqual({ items: [second], next_cursor: null });
  await expect(call("project_show", { project_id: a }, signal)).resolves.toEqual(denied);
  online.mockClear();
  await expect(call("context", { project_id: uuid() }, signal)).resolves.toEqual(denied);
  expect(online).not.toHaveBeenCalled();
});

it.each(["退出", "更换", "延长"])("核对第二本期间首本%s，书目不交付旧快照", async (reason) => {
  const { current, ref, active, create, make, denied } = onlineFixture();
  const other = create(current);
  const second = {
    ...active,
    project_id: uuid(),
    grant_id: uuid(),
    binding: { ...active.binding, session_id: other.id }
  };
  other.check(second);
  const currentBook = { ref, active },
    otherBook = { ref: other, active: second };
  const [first, last] =
    ref.id < other.id ? ([currentBook, otherBook] as const) : ([otherBook, currentBook] as const);
  vi.spyOn(transport, "runAction").mockImplementation(({ session_id }) => {
    if (session_id === first.ref.id) return Promise.resolve(first.active);
    if (reason === "退出") first.ref.forget();
    else if (reason === "更换") make();
    else
      first.ref.check({
        ...first.active,
        expires_at: new Date(Date.parse(first.active.expires_at) + 300000).toISOString()
      });
    return Promise.resolve(last.active);
  });
  await expect(dispatch(current)("project_list", {}, AbortSignal.timeout(5000))).resolves.toEqual(denied);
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

it("同一委托按意图隔离未明写入，跨进程可独立查回，另一委托不可代查或重投", () => {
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
  expect(reserve(a, op)).toEqual(receipt);
  expect(reserve(a, { ...op, text: "改写" })).toEqual({ error_code: "request.idempotency_conflict" });
  const next = { ...op, operation_id: uuid(), text: "独立备选" };
  const other = new Delegation(a.registration, a.id);
  expect(reserve(other, next)).toEqual(next);
  expect(reserve(other, { op: "context" })).toEqual({ op: "context" });
  expect(pendingPage(other).pending_operations.sort()).toEqual([op.operation_id, next.operation_id].sort());
  expect(pendingPage(b).pending_operations).toEqual([]);
  refused(other, next, { error_code: "cli.scope_denied" });
  expect(pendingPage(a).pending_operations).toEqual([op.operation_id]);
  expect(reserve(a, { ...op, operation_id: uuid() })).toEqual(busy);
  expect(reserve(a, receipt)).toEqual(receipt);
  expect(reserve(b, receipt)).toEqual({ error_code: "cli.resource_not_found" });
  expect(reserve(b, op)).toEqual({ error_code: "cli.resource_not_found" });
  refused(a, op, { error_code: "system.dependency_unavailable" });
  expect(reserve(a, op)).toEqual(receipt);
  refused(a, op, { error_code: "cli.scope_denied" });
  expect(reserve(a, op)).toEqual(op);
  const index = readFileSync(join(root, ".maestro-sessions", "checks"));
  expect(index.includes(op.text) || index.includes(Buffer.alloc(32, 42))).toBe(false);
});

it("未明操作分页只在当前委托内延续，旧版单槽缺原记录时禁止猜测", () => {
  const { create } = isolated();
  const a = create();
  const basis_id = uuid();
  for (let i = 0; i < 51; i++) {
    const op = { op: "submit", operation_id: uuid(), basis_id, kind: "discussion", text: String(i) } as const;
    expect(reserve(a, op)).toEqual(op);
  }
  const page = pendingPage(a);
  expect(page.pending_operations).toHaveLength(50);
  const end = pendingPage(a, page.next_cursor ?? "");
  expect(end.next_cursor).toBeNull();
  expect(new Set([...page.pending_operations, ...end.pending_operations]).size).toBe(51);
  a.current((local, row) => {
    local.put(a.id, { ...row, outstanding: uuid() });
  });
  expect(() => pendingPage(a)).toThrow("核对旧操作");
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

it("分次协作按服务端最新截止复核，不能重放旧状态", () => {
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
  const lost = uuid();
  expect(request({ operation_id: lost, text: "第二稿" })).toMatchObject({ op: "submit" });
  const reopened = new Delegation(ref.registration, ref.id);
  const query = { op: "receipt", operation_id: item.operation_id } as const;
  expect(reserve(reopened, query)).toEqual(query);
  expect(pendingPage(reopened).pending_operations).toEqual([lost]);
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

it.each(["退出", "到期", "网页延长"])("独立核验后发生%s，不交付旧状态或唤起提醒", async (reason) => {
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
  const handoff = vi.spyOn(launch, "follow").mockResolvedValue(undefined);
  // 第一次在线核验结束到实际交付之间，独立进程可能撤权或跨过原截止。
  const check = ref.check.bind(ref);
  vi.spyOn(ref, "check").mockImplementationOnce((status) => {
    check(status);
    if (reason === "退出") ref.forget();
    else clock.mockReturnValue(now + 2500);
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
    expect(handoff).not.toHaveBeenCalled();
  } finally {
    handoff.mockRestore();
    read.mockRestore();
    clock.mockRestore();
  }
});
