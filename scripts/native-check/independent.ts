/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：用进程退出、迟到响应和离线退出核对分次命令，传输只指向测试回环。
 */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  CliBeginPayloadSchema,
  CliGrantEndPayloadSchema,
  createUuidV7 as uuid
} from "@narrative-maestro/shared";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { windowsStore, type Registration } from "../native/package.ts";
import type { loopback, Probe } from "./pair.ts";
import { independentClient } from "./single.ts";
import { example } from "./writing.ts";
import { win, runChild } from "./process.ts";
import { testVaultAvailable } from "./keyring.ts";

export async function independentTrials(
  row: Registration,
  cwd: string,
  server: Awaited<ReturnType<typeof loopback>>,
  change: (env: NodeJS.ProcessEnv) => Promise<void>
) {
  const exe = row.path,
    calls = server.count();
  const listed = await runChild({ exe, cwd, args: ["remote", "list"] });
  assert.ok(listed.includes("本机写作机"));
  await runChild({ exe, cwd, args: ["remote", "add"], input: "1\n", status: 2 });
  await runChild({ exe, cwd, args: ["remote", "add", "--jsonl"], input: "{}\n", status: 2 });
  const store = join(dirname(exe), windowsStore);
  const original = win ? readFileSync(store) : undefined;
  try {
    if (win) appendFileSync(store, "changed");
    const failure = await runChild({
      exe,
      cwd,
      args: ["auth", "login", "--jsonl"],
      input: '{"op":"pair.begin"}\n',
      status: 1,
      onExited: (_id, err) => {
        assert.ok(err.includes("connect 前台模式"));
      }
    });
    assert.ok(failure.trim() === '{"error_code":"system.dependency_unavailable"}');
    console.log("系统安全存储不可用，未发起配对，须显式进入前台");
  } finally {
    if (original) writeFileSync(store, original);
  }
  assert.equal(server.count(), calls);
  if (!testVaultAvailable()) return;
  const c = await independentClient(exe, cwd);
  const { allowed, common } = example();
  let session = "",
    proof = "",
    approved = false,
    offline = false,
    writes = 0;
  const { basis_id } = common;
  const operation_id = uuid();
  const text = "暮色🌆 \r\n\n纸页  ";
  const interrupted = new AbortController();
  const saved = {
    ...common,
    operation_id,
    kind: "draft",
    chapter_id: allowed.chapter_id,
    executor: row.entry.assistant,
    contribution_id: uuid()
  };
  let boundary: { time: number; checks: number; renewed: boolean } | undefined;
  let hold: ((reply: () => void) => void) | undefined;
  const respond: Probe = (frame, reply, disconnect, deny) => {
    const { op, payload, session_id } = frame;
    if (op === "pair.begin") {
      const data = CliBeginPayloadSchema.parse(payload);
      const expected = createHash("sha256")
        .update("nm-pair-v2")
        .update(Buffer.from(frame.proof, "base64url"))
        .digest("base64url");
      assert.ok(
        data.entry_id === row.entry.entry_id &&
          data.assistant === row.entry.assistant &&
          data.mode === "independent" &&
          expected === data.pair_code &&
          frame.proof !== proof &&
          session !== session_id
      );
      session = session_id;
      proof = frame.proof;
      approved = true;
      reply(201, {
        pair_code: expected,
        session_id,
        pending_until: new Date(Date.now() + 600000).toISOString()
      });
      return;
    }
    assert.ok(session === session_id && proof === frame.proof && approved);
    if (op === "status") {
      if (boundary) {
        boundary.checks++;
        if (boundary.checks === 1) boundary.time = Date.now() + 1250;
        else if (!boundary.renewed && Date.now() >= boundary.time) {
          deny();
          return;
        }
      }
      reply(200, {
        ...allowed,
        ...(boundary &&
          (boundary.checks === 1 || !boundary.renewed) && {
            expires_at: new Date(boundary.time).toISOString()
          }),
        binding: { assistant: row.entry.assistant, session_id, device_name: "本机", mode: "independent" }
      });
      return;
    }
    if (op === "auth.logout") {
      CliGrantEndPayloadSchema.parse(payload);
      if (offline) disconnect();
      else {
        approved = false;
        reply(200, { ended: true });
      }
      return;
    }
    if (op === "context") {
      const read = () => {
        reply(200, { basis_id, materials: [{ ...allowed.materials[0], text }], question: "下一页？" });
      };
      if (boundary) setTimeout(read, Math.max(1, boundary.time - Date.now() + 50));
      else if (hold) hold(read);
      else read();
      return;
    }
    assert.ok(payload["operation_id"] === operation_id);
    if (op === "submit") {
      assert.ok(
        payload["text"] === text && payload["basis_id"] === basis_id && payload["executor"] === saved.executor
      );
      writes++;
      // 在服务端已记录写入、回执尚未发出时，只结束本测试启动的客户端。
      interrupted.abort();
      return;
    }
    assert.ok(op === "receipt");
    reply(200, saved);
  };
  try {
    await server.separate(respond, async () => {
      const { session_id } = await c.login();
      const read = { op: "context", session_id };
      await c.restart();
      assert.ok(JSON.stringify(await c.run("context", read)).includes("下一页"));
      const submit = { op: "submit", session_id, basis_id, operation_id, kind: "draft", text };
      await runChild({
        exe,
        cwd,
        env: c.env(),
        args: ["submit", "draft", "--jsonl"],
        input: JSON.stringify(submit) + "\n",
        terminate: interrupted.signal
      });
      await c.restart();
      // 查回前，同号改稿冲突，换号重投被阻止。原号同参只能取回已记录的回执。
      await c.error("submit draft", { ...submit, text: "另一稿" }, "request.idempotency_conflict");
      await c.error("submit draft", { ...submit, operation_id: uuid() }, "request.idempotency_in_progress");
      assert.deepEqual(await c.run("submit draft", submit), saved);
      const receipt = await c.run("receipt", { op: "receipt", session_id, operation_id });
      assert.deepEqual(receipt, saved);
      const retried = await Promise.all([c.run("submit draft", submit), c.run("submit draft", submit)]);
      assert.deepEqual(retried, [saved, saved]);
      assert.equal(writes, 1);

      // 退出期间已有读取即使拿到有效的原始响应，也不得把正文交给助手。
      const pending = new Promise<() => void>((resolve) => {
        hold = resolve;
      });
      const waiting = c.error("context", read, "cli.grant_invalid");
      const send = await Promise.race([
        pending,
        waiting.then(() => {
          throw new Error("未进入延迟响应");
        })
      ]);
      try {
        assert.deepEqual(await c.logout(session_id), { ended: true });
      } finally {
        hold = undefined;
        send();
        await waiting;
      }
      const before = server.count();
      await c.error("context", read, "cli.grant_invalid");
      assert.equal(server.count(), before);

      const another = await c.login();
      offline = true;
      await c.error(
        "auth logout",
        { op: "auth.logout", session_id: another.session_id, operation_id: uuid() },
        "system.dependency_unavailable",
        1,
        (err) => {
          assert.ok(err.includes("本机已退出，写作机是否收回尚未确认"));
        }
      );
      const after = server.count();
      await c.restart();
      await c.error("auth status", { op: "status", session_id: another.session_id }, "cli.grant_invalid");
      assert.ok(approved && server.count() === after);
      offline = false;
      // 在读稿请求和响应之间越过已知的截止点。只有写作机明确确认同一授权
      // 已经被本人延续，才可交付原有结果，复核本身不再读取正文。
      for (const renewed of [false, true]) {
        const pending = await c.login();
        const input = { op: "context", session_id: pending.session_id };
        boundary = { time: 0, checks: 0, renewed };
        const before = server.count();
        if (!renewed) await c.error("context", input, "cli.grant_invalid");
        else assert.ok(JSON.stringify(await c.run("context", input)).includes("下一页"));
        assert.equal(boundary.checks, 2);
        assert.equal(server.count() - before, 3);
        boundary = undefined;
        if (renewed) await c.logout(pending.session_id);
      }
      const last = await c.login();
      await c.status(last.session_id);
      const count = server.count();
      await change(c.env());
      await c.error("auth status", { op: "status", session_id: last.session_id }, "cli.grant_invalid");
      assert.equal(server.count(), count);
      console.log(
        "独立命令",
        win ? "Windows 凭据管理器" : "临时密钥环",
        c.count(),
        "个进程，写入被中断只查回，迟到正文、到点复核、离线退出和更换助手通过"
      );
    });
  } finally {
    await c.close();
  }
}
