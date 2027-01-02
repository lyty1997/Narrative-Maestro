/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：仅限隔离来宾的一次性双向认证链路，用运行号、账号和顺序逐帧校验。
 */
import { X509Certificate } from "node:crypto";
import type { TLSSocket } from "node:tls";
import { z } from "zod";
import { activationDelay, guard } from "./lab.ts";
import { sample, type Actor } from "./fixture.ts";

export const port = 43628;
export const trial = z.string().regex(/^[a-f0-9]{24}$/u);
export const identifiers = z
  .strictObject({
    tenant: z.uuid(),
    account: z.uuid(),
    chapter: z.uuid(),
    project: z.uuid(),
    denied: z.tuple([z.uuid(), z.uuid()])
  })
  .refine((x) => new Set([x.project, ...x.denied]).size === 3);

// 握手后仅接收当轮标识。样书与账号仍由桌面按相同约定独立计算。
export function beginDesktop(run: string, key: Actor, body: unknown) {
  const { tenant, account, project, chapter, denied } = identifiers.parse(body);
  const workspace = "nm-" + key + "-" + run;
  const author = {
    tenant,
    account,
    workspace,
    email: workspace + "@example.invalid",
    book: { ...sample(run, key), project, chapter }
  };
  return { author, denied };
}
export const publicCert = z
  .string()
  .max(4096)
  .regex(/^-----BEGIN CERTIFICATE-----\n[A-Za-z0-9+/=\n]+\n-----END CERTIFICATE-----$/u);
export function pin(cert: string): string {
  return new X509Certificate(publicCert.parse(cert)).fingerprint256;
}
// 核实交换的叶证书确实按本轮样本签发。最终仍由双方的 TLS 栈根据各自的时钟验签。
export function certificateDelay(cert: string, sample: number, current: number) {
  const leaf = new X509Certificate(publicCert.parse(cert));
  const from = leaf.validFromDate.getTime(),
    until = leaf.validToDate.getTime();
  const second = Math.floor(sample / 1000) * 1000;
  guard(from === second - 60_000 && until === second + 3_600_000);
  return activationDelay(from, until, current);
}
export const tlsPolicy = {
  minVersion: "TLSv1.3",
  maxVersion: "TLSv1.3",
  rejectUnauthorized: true
} as const;
export function peer(socket: TLSSocket, address: string): string {
  guard(socket.authorized && socket.remoteAddress === address && socket.getProtocol() === "TLSv1.3");
  guard(!socket.isSessionReused());
  return socket.getPeerX509Certificate()?.fingerprint256 ?? "";
}
export const phases = z.enum([
  "ready",
  "begin",
  "installed",
  "codes",
  "paired",
  "failed",
  "enrolled",
  "verify",
  "before",
  "checked",
  "after",
  "stable",
  "revoked",
  "creative",
  "lock",
  "locked",
  "rejected",
  "released",
  "pause",
  "held",
  "preview",
  "paused",
  "interrupt",
  "interrupted",
  "reconcile",
  "restored",
  "recorded",
  "done",
  "stop",
  "stopped"
]);
type Phase = z.infer<typeof phases>;
export function decode(frame: string, run: string, actor: Actor, n: number, phase: Phase): unknown {
  guard(Buffer.byteLength(frame) <= 8192);
  return z
    .strictObject({
      run: z.literal(trial.parse(run)),
      actor: z.literal(actor),
      n: z.literal(n),
      phase: z.literal(phase),
      body: z.unknown()
    })
    .parse(JSON.parse(frame)).body;
}
export function link(socket: TLSSocket, run: string, actor: Actor, controller = new AbortController()) {
  const { signal } = controller;
  signal.throwIfAborted();
  guard(!socket.destroyed);
  let seq = 0;
  let stopRequested = false;
  let stopped = false;
  let buffer = "";
  const stream = socket.setEncoding("utf8")[Symbol.asyncIterator]();
  const destroy = () => {
    socket.destroy();
  };
  socket.on("error", destroy);
  // 只有核实过的桌面加入本轮。未确认的断开必须唤醒另一端和向上游传递取消。
  signal.addEventListener("abort", destroy, { once: true });
  socket.once("close", () => {
    signal.removeEventListener("abort", destroy);
    if (!stopped && !stopRequested) controller.abort();
  });
  socket.setTimeout(12 * 60_000, () => socket.destroy());
  return {
    signal,
    get stopRequested() {
      return stopRequested;
    },
    get stopped() {
      return stopped;
    },
    send(phase: Phase, body: unknown = true) {
      signal.throwIfAborted();
      const frame = JSON.stringify({ run, actor, n: ++seq, phase, body });
      guard(!socket.destroyed && Buffer.byteLength(frame) <= 8192);
      socket.write(frame + "\n");
    },
    async read(phase: Phase) {
      signal.throwIfAborted();
      while (!buffer.includes("\n")) {
        const next = await stream.next();
        signal.throwIfAborted();
        guard(!next.done && typeof next.value === "string");
        buffer += next.value;
        guard(buffer.length <= 16384);
      }
      const i = buffer.indexOf("\n");
      const frame = buffer.slice(0, i);
      buffer = buffer.slice(i + 1);
      const actual = z.object({ phase: phases }).parse(JSON.parse(frame)).phase;
      const result = decode(frame, run, actor, ++seq, actual);
      if (actual === "stop" && result === true) stopRequested = true;
      guard(actual === phase);
      if (phase === "stopped" && result === true) stopped = true;
      return result;
    },
    async ack(phase: Phase, budgetMs?: number) {
      if (budgetMs === undefined) {
        guard((await this.read(phase)) === true);
        return;
      }
      // 等待中仍可能收到半帧。锁内用整帧的单调期限，超时后废弃连接和未完成的读取。
      const until = performance.now() + budgetMs;
      const timer = setTimeout(() => socket.destroy(), budgetMs);
      try {
        guard((await this.read(phase)) === true && performance.now() < until);
      } finally {
        clearTimeout(timer);
      }
    },
    close() {
      socket.end();
      socket.destroySoon();
    }
  };
}
export type Wire = ReturnType<typeof link>;
