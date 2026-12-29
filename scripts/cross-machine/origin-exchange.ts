/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：独立测试原站按本轮双端证书分发虚构夹具，核验归属、拒绝后的业务状态与登记回收。
 */
import { lstatSync, readFileSync } from "node:fs";
import { createServer, type TLSSocket } from "node:tls";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import postgres from "postgres";
import { z } from "zod";
import { actors, type Actor, type Dataset } from "./fixture.ts";
import { guard } from "./lab.ts";
import { link, peer, pin, port, publicCert, tlsPolicy, type Wire } from "./live-link.ts";
import { references, referenceHash, type Refs } from "./removal-history.ts";
import { receive } from "./origin-control.ts";
import { completion, type Proof } from "./batch-policy.ts";

export const credentials = z
  .strictObject({
    cert: publicCert,
    key: z.string().max(8192),
    a: publicCert,
    b: publicCert,
    client: z.ipv4()
  })
  .refine((c) => new Set([pin(c.cert), pin(c.a), pin(c.b)]).size === 3);

export async function connectDesktops(
  run: string,
  writer: string,
  c: z.infer<typeof credentials>,
  controller: AbortController
) {
  const { signal } = controller;
  signal.throwIfAborted();
  const sessions = new Map<Actor, Wire>();
  const sockets = new Set<TLSSocket>();
  const server = createServer(
    {
      key: c.key,
      cert: c.cert,
      ca: [c.a, c.b],
      requestCert: true,
      ...tlsPolicy,
      handshakeTimeout: 5000
    },
    (socket) => {
      try {
        const id = peer(socket, c.client);
        const key = actors.find((k) => pin(c[k]) === id);
        guard(key && !sessions.has(key) && server.listening);
        sockets.add(socket);
        sessions.set(key, link(socket, run, key, controller));
      } catch {
        socket.destroy();
      }
    }
  );
  const failure = new AbortController();
  server.on("error", () => {
    failure.abort();
  });
  server.listen({ port, host: writer, signal });
  function close() {
    if (server.listening) server.close();
    for (const s of sockets) s.destroy();
  }
  try {
    const end = performance.now() + 300000;
    while (sessions.size < 2) {
      failure.signal.throwIfAborted();
      guard(performance.now() < end);
      await delay(250, undefined, { signal });
    }
    server.close();
    const a = sessions.get("a"),
      b = sessions.get("b");
    guard(a && b);
    await Promise.all([a.ack("ready"), b.ack("ready")]);
    signal.throwIfAborted();
    return { a, b, close };
  } catch (error) {
    close();
    throw error;
  }
}

const state = z.object({ devices: references, removed: references.optional() });
// 空活动列表不代表全新实例。管理器仍会逐项查询历史禁用行。
export function assertFreshRegistry(value: unknown, previous: Refs = []) {
  const current = state.parse(value);
  guard(current.devices.length === 0 && referenceHash(current.removed ?? []) === referenceHash(previous));
}
function readRegistry() {
  const path = "/etc/narrative-maestro/transport.json";
  const file = lstatSync(path);
  guard(file.isFile() && file.uid === 0 && !(file.mode & 0o022));
  return state.parse(JSON.parse(readFileSync(path, "utf8")));
}
export function requireFreshInstance(previous: Refs = []) {
  assertFreshRegistry(readRegistry(), previous);
}
export function registry() {
  return readRegistry().devices;
}
export async function confirmOwner(url: string, data: Dataset, k: Actor, id: string) {
  const device = registry().find((d) => d.deviceId === id);
  guard(device);
  const sql = postgres(url, { max: 1, onnotice: () => undefined });
  try {
    const rows = await sql`select tenant_id,user_id from public.cli_web_owner(${id},${device.fingerprint})`;
    guard(
      rows.length === 1 && rows[0]?.["tenant_id"] === data[k].tenant && rows[0]["user_id"] === data[k].account
    );
  } finally {
    await sql.end({ timeout: 2 });
  }
}

// 通过应用角色分别核对两个租户，防止查询无可见行时误判成零副作用。
export async function observe(url: string, data: Dataset, created?: { project: string; chapter: string }) {
  const sql = postgres(url, { max: 1, onnotice: () => undefined });
  try {
    const snapshots = [];
    for (const k of actors) {
      const user = data[k];
      const snapshot = await sql.begin("isolation level repeatable read read only", async (tx) => {
        await tx`select set_config('app.tenant_id',${user.tenant},true),set_config('app.user_id',${user.account},true)`;
        const rows = await tx`select p.id as project_id,p.title,c.id,c.draft_revision,c.draft_content_temp,
          c.status='BACKLOG' and c.git_ref is null as untouched
          from projects p left join chapters c on c.project_id=p.id`;
        const books = k === "a" ? [user.book, data.second] : [user.book];
        const extra = k === "b" ? created : undefined;
        if (extra)
          guard(rows.some((row) => row["id"] === extra.chapter && row["project_id"] === extra.project));
        guard(
          rows.length === books.length + Number(!!extra) &&
            books.every((book) =>
              rows.some(
                (row) =>
                  row["id"] === book.chapter &&
                  row["project_id"] === book.project &&
                  row["title"] === book.title &&
                  row["untouched"] === true &&
                  Number(row["draft_revision"]) === book.revision &&
                  row["draft_content_temp"] === book.draft
              )
            )
        );
        const [counts] = await tx`select
          (select count(*)::int from chapter_versions) as versions,
          (select count(*)::int from cli_contributions) as contributions,
          (select count(*)::int from event_store) as events,
          (select count(*)::int from writing_attempts) as tasks,
          (select count(*)::int from chapter_decisions) as decisions,
          (select count(*)::int from llm_usage_events) as usage`;
        guard(counts?.["usage"] === (extra ? 4 : 0) && counts["contributions"] === 0);
        guard(counts["versions"] === (extra ? 3 : 0) && counts["decisions"] === Number(!!extra));
        return counts;
      });
      snapshots.push(snapshot);
    }
    return snapshots;
  } finally {
    await sql.end({ timeout: 2 });
  }
}
export async function business(
  wire: Wire,
  url: string,
  data: Dataset,
  progress: (stage: string) => void,
  afterRevocation?: () => Promise<void>
) {
  progress("grant");
  wire.send("verify", afterRevocation ? "workbench" : true);
  await wire.ack("before");
  progress("before");
  const before = await observe(url, data);
  wire.send("checked");
  progress("isolation");
  try {
    await wire.ack("after");
  } finally {
    progress("after");
    guard(isDeepStrictEqual(before, await observe(url, data)));
  }
  wire.send("stable");
  if (afterRevocation) {
    progress("revoke");
    await wire.ack("revoked");
    await afterRevocation();
    wire.send("recorded");
  }
  progress("readback");
  await wire.ack("done");
  wire.send("stop");
  await wire.ack("stopped");
  wire.close();
}
export async function awaitRemoval(
  signal: AbortSignal,
  prior: Refs,
  url: string,
  data: Dataset,
  ids: Map<string, string>,
  batch?: { run: string; proofs: Map<string, Proof> }
) {
  signal.throwIfAborted();
  const { devices, removed } = readRegistry();
  guard(referenceHash(removed ?? []) === referenceHash(prior) && devices.length <= 2);
  // 浏览器可能在激活后、回报编号前断开。仍要以本轮两个账户的服务器绑定核对归属。
  const owners = new Set<string>();
  for (const d of devices) {
    signal.throwIfAborted();
    const sql = postgres(url, { max: 1, onnotice: () => undefined });
    try {
      const rows =
        await sql`select tenant_id,user_id from public.cli_web_owner(${d.deviceId},${d.fingerprint})`;
      const k = actors.find(
        (k) => data[k].tenant === rows[0]?.["tenant_id"] && data[k].account === rows[0]["user_id"]
      );
      guard(rows.length === 1 && k && !owners.has(k) && (!ids.has(k) || ids.get(k) === d.deviceId));
      owners.add(k);
    } finally {
      await sql.end({ timeout: 2 });
    }
  }
  signal.throwIfAborted();
  for (const k of ids.keys()) guard(owners.has(k));
  const expected = references.parse([...prior, ...devices]);
  if (batch) {
    guard(devices.length === batch.proofs.size && ids.size === devices.length);
    const bindings = actors
      .filter((k) => owners.has(k))
      .map((actor) => ({
        actor,
        account: data[actor].account,
        tenant: data[actor].tenant,
        proof: batch.proofs.get(actor)
      }));
    console.log(JSON.stringify(completion.parse({ run: batch.run, stopped: true, bindings })));
    guard((await receive(process.stdin.iterator({ destroyOnReturn: false }), 32)) === "REMOVED");
  } else if (devices.length) {
    console.error("PVE: sudo ./maestro-writer remove");
    for (const d of devices) console.error("DEVICE", d.deviceId);
    while (registry().length) {
      await delay(1000, undefined, { signal });
      const now = readRegistry();
      guard(referenceHash([...now.devices, ...(now.removed ?? [])]) === referenceHash(expected));
    }
  }
  signal.throwIfAborted();
  // 管理器写入移除清单后还要做最后一次 API 回读。不得用定时器宣告成功。
  requireFreshInstance(expected);
  const hash = referenceHash(expected);
  process.stdout.write(hash + "\n");
  guard((await receive(process.stdin.iterator({ destroyOnReturn: false }), 65)) === hash);
  signal.throwIfAborted();
  requireFreshInstance(expected);
  return expected;
}
