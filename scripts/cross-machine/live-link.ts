/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：仅限隔离来宾的一次性双向认证链路，用运行号、账号和顺序逐帧校验。
 */
import { X509Certificate } from "node:crypto";
import type { TLSSocket } from "node:tls";
import { z } from "zod";
import { guard } from "./lab.ts";
import type { Actor } from "./fixture.ts";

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
export const publicCert = z
  .string()
  .max(4096)
  .regex(/^-----BEGIN CERTIFICATE-----\n[A-Za-z0-9+/=\n]+\n-----END CERTIFICATE-----$/u);
export function pin(cert: string): string {
  return new X509Certificate(publicCert.parse(cert)).fingerprint256;
}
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
export function link(socket: TLSSocket, run: string, actor: Actor) {
  let seq = 0;
  let stopRequested = false;
  let stopped = false;
  let buffer = "";
  const stream = socket.setEncoding("utf8")[Symbol.asyncIterator]();
  socket.on("error", () => socket.destroy());
  socket.setTimeout(12 * 60_000, () => socket.destroy());
  return {
    get stopRequested() {
      return stopRequested;
    },
    get stopped() {
      return stopped;
    },
    send(phase: Phase, body: unknown = true) {
      const frame = JSON.stringify({ run, actor, n: ++seq, phase, body });
      guard(!socket.destroyed && Buffer.byteLength(frame) <= 8192);
      socket.write(frame + "\n");
    },
    async read(phase: Phase) {
      while (!buffer.includes("\n")) {
        const next = await stream.next();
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
    async ack(phase: Phase) {
      guard((await this.read(phase)) === true);
    },
    close() {
      socket.end();
      socket.destroySoon();
    }
  };
}
export type Wire = ReturnType<typeof link>;
