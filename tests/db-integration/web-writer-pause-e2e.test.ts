/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在真实子进程、PG 行锁和回环接口上核对暂停顺序，拒绝把正常完成或断链当作取消。
 */

import { fork } from "node:child_process";
import { once } from "node:events";
import { Socket } from "node:net";
import { TLSSocket } from "node:tls";
import { link } from "../../scripts/cross-machine/live-link.ts";
import { join } from "node:path";
import { expect, it } from "vitest";
import { z } from "zod";
import { createUuidV7 as uuid } from "@narrative-maestro/shared";
import {
  duringPreview,
  verifyWriter,
  withWriterLease
} from "../../scripts/cross-machine/workbench-evidence.ts";
import { apiPhase } from "../../scripts/cross-machine/workbench-stages.ts";
import { live, supervise } from "../../scripts/cross-machine/workbench-service.ts";
import { openCliFixture } from "./cli-fixture.ts";
import { readSseChunks } from "./writer-sse.ts";

const enabled =
  process.platform === "linux" && !!process.env["GITEA_ADMIN_TOKEN"] && !!process.env["GITEA_BASE_URL"];
const apiPath = join(process.cwd(), "apps/api");

// 使用与批次相同的配置和进程组。受管回环入口不接管宿主机的设备或套接字。
async function api() {
  const env = {
    ...apiPhase("creative", true),
    ...Object.fromEntries(
      [
        "GITEA_BASE_URL",
        "GITEA_ADMIN_TOKEN",
        "GITEA_ORG",
        "APP_DATABASE_URL",
        "SYSTEM_DATABASE_URL",
        "VALKEY_URL"
      ].map((key) => [key, z.string().min(1).parse(process.env[key])])
    )
  };
  const child = fork(join(process.cwd(), "scripts/runtime-api.ts"), {
    env,
    cwd: apiPath,
    execArgv: ["--import", "tsx"],
    detached: true,
    stdio: ["ignore", "ignore", "ignore", "ipc"]
  });
  const deadline = AbortSignal.timeout(15000);
  try {
    const started: unknown = await Promise.race([
      once(child, "message", { signal: deadline }),
      once(child, "exit", { signal: deadline })
    ]);
    const [{ port }] = z
      .tuple([z.object({ type: z.literal("api-listening"), port: z.int().positive() })])
      .rest(z.unknown())
      .parse(started);
    const close = supervise(child, port, true, env);
    return { close, origin: "http://127.0.0.1:" + String(port), running: () => live(child) };
  } catch (error) {
    if (live(child) && child.kill("SIGKILL"))
      await once(child, "exit", { signal: AbortSignal.timeout(3000) });
    throw error;
  }
}

function client(origin: string, cookie: string) {
  return async (path: string, body?: object, key?: string) => {
    const stream = path.endsWith("/generate");
    return await fetch(origin + "/api/v1" + path, {
      method: !body ? "GET" : key ? "POST" : "PATCH",
      redirect: "error",
      signal: AbortSignal.timeout(18000),
      headers: {
        cookie,
        "x-csrf-token": "fixture",
        "content-type": "application/json",
        accept: stream ? "text/event-stream" : "application/json",
        ...(key ? { "idempotency-key": key } : {})
      },
      ...(body ? { body: JSON.stringify(body) } : {})
    });
  };
}
type Client = ReturnType<typeof client>;
async function prepare(call: Client) {
  async function write(path: string, body: object, operation?: string) {
    const response = await call(path, body, operation ? operation + ":" + uuid() : undefined);
    expect(response.ok, path.split("/").at(-1)).toBe(true);
    return z.object({ data: z.unknown() }).parse(await response.json()).data;
  }
  const record = z.object({ id: z.uuidv7() });
  const project = record.parse(
    await write(
      "/projects",
      {
        title: "暂泊",
        template_id: "xuanhuan",
        guidance_level: "balanced",
        auto_advance: true
      },
      "project.create"
    )
  ).id;
  const p = "/projects/" + project;
  await write(
    p + "/director/messages",
    { client_message_id: uuid(), content: "渡船靠上码头。", response_mode: "sync" },
    "director.message.create"
  );
  await write(
    p + "/stages/advance",
    { from_status: "INSPIRATION", to_status: "OUTLINE", user_decision_id: uuid() },
    "project.stage.advance"
  );
  const chapter = record.parse(
    await write(p + "/chapters", { chapter_number: 1, title: "来客" }, "chapter.create")
  ).id;
  const rule = record.parse(
    await write(p + "/rules", { chapter_number: 1, detailed_outline: "风暴平息。" }, "rule.create")
  ).id;
  const root = "/chapters/" + chapter;
  await write(root + "/draft", {
    draft_revision: 1,
    chapter_revision: 1,
    base_git_ref: null,
    draft_session_id: uuid(),
    client_updated_at: new Date().toISOString(),
    draft_content_temp: "试写"
  });
  await write(root + "/draft/discard", { draft_revision: 2 }, "chapter.draft.discard");
  return {
    target: { project, chapter },
    root,
    command: { chapter_revision: 1, rule_id: rule, rule_revision: 1 }
  };
}

async function readPreview(response: Response) {
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toContain("text/event-stream");
  const stream = response.body?.pipeThrough(new TextDecoderStream()).getReader();
  if (!stream) throw Error("未开始生成");
  let buffer = "";
  for (;;) {
    const frame = await stream.read();
    if (frame.done || buffer.length > 65536) throw Error("无生成首段");
    buffer += frame.value;
    const boundary = buffer.lastIndexOf("\n");
    if (boundary >= 0 && readSseChunks(buffer.slice(0, boundary)).some((x) => x.type === "content"))
      return stream;
  }
}

it.runIf(enabled)(
  "锁等待超时、桌面断链与伪预览均释放本轮事务且不启动取消",
  async () => {
    const f = await openCliFixture();
    try {
      const user = await f.author();
      const identity = { tenant: user.tenantId, account: user.userId };
      const url = z.url().parse(process.env["APP_DATABASE_URL"]);
      const server = await api();
      try {
        const { target } = await prepare(client(server.origin, user.cookie));
        let attempts = 0;
        const stop = () => {
          attempts++;
          return Promise.resolve();
        };
        let ready = false;
        const report = () => {
          ready = true;
          return Promise.resolve();
        };
        await f.admin.begin(async (tx) => {
          const rows =
            await tx`select id from quota_monthly_buckets where project_id=${target.project} for update`;
          expect(rows).toHaveLength(1);
          await expect(duringPreview(url, identity, target, report, stop)).rejects.toMatchObject({
            code: "55P03"
          });
          expect(ready).toBe(false);
        });
        // 控制端在本轮确实持有行锁时取消。丢弃半帧，验证解锁后可立即写锁，
        // 不能退化成等桌面读帧或 PG 空闲超时才释放。
        const scope = new AbortController();
        const socket = new TLSSocket(new Socket());
        const desktop = link(socket, "ab".repeat(12), "b", scope);
        let interrupted = false;
        const probe = () =>
          f.admin.begin(async (tx) => {
            const rows =
              await tx`select id from quota_monthly_buckets where project_id=${target.project} for update nowait`;
            return rows.length;
          });
        try {
          await expect(
            duringPreview(
              url,
              identity,
              target,
              async () => {
                await expect(probe()).rejects.toMatchObject({ code: "55P03" });
                const pending = desktop.ack("preview", 15000);
                socket.push("{");
                scope.abort();
                interrupted = socket.destroyed;
                await pending;
              },
              stop
            )
          ).rejects.toThrow();
          expect(interrupted).toBe(true);
          expect(scope.signal.aborted).toBe(true);
          expect(await probe()).toBe(1);
        } finally {
          socket.destroy();
        }
        const offline = () => Promise.reject(Error("桌面断链"));
        await expect(duringPreview(url, identity, target, offline, stop)).rejects.toThrow("桌面断链");
        await expect(duringPreview(url, identity, target, report, stop)).rejects.toThrow(
          "隔离测试断言未满足"
        );
        expect(ready).toBe(true);
        expect(attempts).toBe(0);
        expect(server.running()).toBe(true);
        expect(await probe()).toBe(1);
      } finally {
        await server.close();
      }
    } finally {
      await f.close();
    }
  },
  40000
);

it.runIf(enabled).each(["保持连接", "预览后断开"] as const)(
  "锁内 SIGTERM，解锁后正常退出，重启只读暂停并按原号查回 %s",
  async (mode) => {
    const f = await openCliFixture();
    try {
      const user = await f.author();
      const identity = { tenant: user.tenantId, account: user.userId };
      const url = z.url().parse(process.env["APP_DATABASE_URL"]);
      const cache = z.url().parse(process.env["VALKEY_URL"]);
      const first = await api();
      const key = "chapter.generate:" + uuid();
      let prepared: Awaited<ReturnType<typeof prepare>>;
      try {
        const call = client(first.origin, user.cookie);
        prepared = await prepare(call);
        const { target, root, command } = prepared;
        await withWriterLease(cache, identity, target, async () => {
          const conflict = await call(root + "/generate", command, "chapter.generate:" + uuid());
          expect(conflict.status).toBe(423);
          expect(await conflict.json()).toMatchObject({ error_code: "chapter.streaming_locked" });
        });
        let preview: ReadableStreamDefaultReader<string> | undefined;
        try {
          await duringPreview(
            url,
            identity,
            target,
            async () => {
              preview = await readPreview(await call(root + "/generate", command, key));
              if (mode === "预览后断开") await preview.cancel();
            },
            async () => {
              await first.close.stopWriter();
              expect(first.running()).toBe(true);
              const [state] = await f.admin`select draft_substate,git_ref is null as empty,
            (select count(*)::int from chapter_versions where chapter_id=${target.chapter}) as versions
            from chapters where id=${target.chapter}`;
              expect(state).toMatchObject({ draft_substate: "streaming", empty: true, versions: 0 });
            }
          );
        } finally {
          await preview?.cancel();
        }
      } finally {
        await first.close();
      }
      expect(first.running()).toBe(false);
      const next = await api();
      try {
        const { target, root, command } = prepared;
        await verifyWriter(url, identity, target, false);
        const query = client(next.origin, user.cookie);
        const replay = await query(root + "/generate", command, key);
        expect(replay.status).toBe(200);
        const events = readSseChunks(await replay.text());
        expect(events).toMatchObject([
          { type: "progress", sequence: 1, payload: { stage: "completed" } },
          {
            type: "done",
            sequence: 2,
            payload: { chapter_id: target.chapter, completion_status: "cancelled" }
          }
        ]);
        await verifyWriter(url, identity, target, false);
        await expect(verifyWriter(url, identity, target, true)).rejects.toThrow();
      } finally {
        await next.close();
      }
    } finally {
      await f.close();
    }
  },
  60000
);
