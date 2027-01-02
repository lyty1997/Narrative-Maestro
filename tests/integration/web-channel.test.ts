/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：用真实本机专用套接字及合成归属检验工作台通道的交付和撤销。
 */

import { once } from "node:events";
import { createServer, connect } from "node:net";
import { mkdtemp, rmdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { openWebChannel, type WebBinding, type WebRoute } from "../../apps/api/src/cli/web-channel.ts";

const input = {
  operation_id: "01a2ab5c-f5b8-7492-9641-81882a4c052e",
  origin_id: "1".repeat(32),
  local_port: 32001
};
const owner = {
  instance: "one",
  device: "paired",
  account: "author",
  tenant: "space",
  generation: "1",
  fingerprint: "paired-key"
};
const connection = () => new AbortController();
const verify = () => Promise.resolve(owner);
function route(read: WebRoute["read"]): WebRoute {
  return { method: "GET", path: "/events", stream: true, read };
}
describe("P02", () => {
  it("rejects client targets, ambiguous routes, inactive and ownerless registrations", async () => {
    for (const data of [
      { url: "/" },
      { account: "author" },
      { local_port: 1023 },
      { local_port: 65536 },
      { local_port: "32001" },
      { origin_id: "A".repeat(32) },
      { operation_id: "invalid" }
    ])
      await expect(openWebChannel({ ...input, ...data }, connection().signal, verify, [])).rejects.toThrow();
    for (const record of [undefined, { ...owner, tenant: "" }])
      await expect(
        openWebChannel(input, connection().signal, () => Promise.resolve(record), [])
      ).rejects.toThrow();
    for (const path of [
      "/../admin",
      "/x//y",
      "/x%2fy",
      "//host",
      "/x?file=1",
      "/api/auth/dev-login",
      "/api/v1/cli-device-pairing",
      "/api/cli/v1/session",
      "/api/admin"
    ])
      await expect(
        openWebChannel(input, connection().signal, verify, [
          {
            ...route(async function* () {
              yield await Promise.resolve(Buffer.of(1));
            }),
            path
          }
        ])
      ).rejects.toThrow();
  });
  it("pins a single local socket and accepts only a listed method and path", async () => {
    const dir = await mkdtemp(join(tmpdir(), "nm-"));
    const address = process.platform === "win32" ? "\\\\.\\pipe\\nm-" + randomUUID() : join(dir, "web.sock");
    let opened = 0;
    const server = createServer((s) => {
      opened++;
      s.end("ok");
    });
    try {
      server.listen(address);
      await once(server, "listening");
      const c = await openWebChannel(input, connection().signal, verify, [
        route(async function* (signal) {
          const socket = connect({ path: address, signal });
          try {
            for await (const bytes of socket) {
              if (!Buffer.isBuffer(bytes)) throw Error();
              yield bytes;
            }
          } finally {
            socket.destroy();
          }
        })
      ]);
      const id = c.reply.channel_id;
      expect(Object.keys(c.reply)).toEqual(["channel_id"]);
      const output: string[] = [];
      const send = (key: string, method: string, path: string) =>
        c.deliver(key, method, path, connection().signal, (data) => {
          output.push(Buffer.from(data).toString());
          return Promise.resolve();
        });
      for (const path of [
        "/api/auth/dev-login",
        "/api/admin",
        "/events?target=other",
        "/api/device-pairing",
        "//events"
      ])
        await expect(send(id, "GET", path)).rejects.toThrow();
      await expect(send(id, "POST", "/events")).rejects.toThrow();
      await expect(send("old", "GET", "/events")).rejects.toThrow();
      await send(id, "GET", "/events");
      c.close();
      await expect(send(id, "GET", "/events")).rejects.toThrow();
      expect(output).toEqual(["ok"]);
      expect(opened).toBe(1);
    } finally {
      if (server.listening)
        await new Promise<void>((resolve) =>
          server.close(() => {
            resolve();
          })
        );
      await rmdir(dir);
    }
  });
  it("blocks late delivery on every ownership change or disconnect, even while the upstream waits", async () => {
    for (const key of [...Object.keys(owner), "disconnect", "removed"]) {
      let current: WebBinding | undefined = owner;
      const link = connection();
      let pulls = 0,
        delivered = 0;
      const c = await openWebChannel(input, link.signal, () => Promise.resolve(current), [
        route(async function* () {
          pulls++;
          yield await Promise.resolve(Buffer.of(1));
          pulls++;
          if (key === "disconnect") link.abort();
          else current = key === "removed" ? undefined : { ...owner, [key]: "other" };
          yield Buffer.of(2);
        })
      ]);
      await expect(
        c.deliver(c.reply.channel_id, "GET", "/events", connection().signal, async () => {
          await Promise.resolve();
          expect(pulls).toBe(1);
          delivered++;
        })
      ).rejects.toThrow();
      expect(delivered).toBe(1);
      expect(c.signal.aborted).toBe(true);
    }
  });
  it("enforces the chunk boundary and releases a failed stream", async () => {
    for (const size of [0, 65536, 65537]) {
      const c = await openWebChannel(input, connection().signal, verify, [
        route(async function* () {
          yield await Promise.resolve(Buffer.alloc(size));
        })
      ]);
      try {
        const delivery = c.deliver(c.reply.channel_id, "GET", "/events", connection().signal, () =>
          Promise.resolve()
        );
        if (size === 65536) await delivery;
        else await expect(delivery).rejects.toThrow();
      } finally {
        c.close();
      }
    }
  });
  it("reserves control capacity and cancels pending readers without terminating the channel", async () => {
    let ready!: () => void;
    const started = new Promise<void>((resolve) => {
      ready = resolve;
    });
    let count = 0;
    const c = await openWebChannel(input, connection().signal, verify, [
      route(async function* (signal) {
        if (++count === 4) ready();
        await once(signal, "abort");
        yield Buffer.of(2);
      }),
      {
        ...route(async function* () {
          yield await Promise.resolve(Buffer.of(1));
        }),
        stream: false,
        path: "/status"
      }
    ]);
    const cancel = connection();
    const run = (path: string) =>
      c.deliver(c.reply.channel_id, "GET", path, cancel.signal, () => Promise.resolve());
    const running = Promise.allSettled(Array.from({ length: 4 }, () => run("/events")));
    try {
      await started;
      await expect(run("/events")).rejects.toThrow();
      await run("/status");
    } finally {
      cancel.abort();
    }
    expect((await running).every((v) => v.status === "rejected")).toBe(true);
    expect(c.signal.aborted).toBe(false);
    c.close();
  });
});
