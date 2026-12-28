/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证 P01 回环来源、固定资源、事件完整性与关闭回收。
 */

import { createServer } from "node:net";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { setImmediate as nextTurn } from "node:timers/promises";
import { request } from "node:http";
import { describe, expect, it } from "vitest";
import { gateway } from "../../scripts/remote-check/p01/gateway.ts";
import { page } from "../../scripts/remote-check/p01/assets.ts";
import { listenWorkbench } from "../../scripts/native/web-listener.ts";

it("禁用演练补丁仍能应用于当前受限入口且不触碰工作树", () => {
  const dir = mkdtempSync(join(tmpdir(), "nm-p01-"));
  try {
    const source = "apps/api/src/cli/transport.ts";
    const read = (name: string) => readFileSync(name, "utf8").replaceAll("\r\n", "\n");
    mkdirSync(join(dir, "apps/api/src/cli"), { recursive: true });
    writeFileSync(join(dir, source), read(source));
    execFileSync("git", ["-c", "core.autocrlf=false", "apply", "--check", "-"], {
      cwd: dir,
      input: read("scripts/remote-check/p01/linux-disabled.patch")
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
type Site = Awaited<ReturnType<typeof gateway>>;

function get(site: Site, path: string, headers: Record<string, string> = {}): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: "127.0.0.1",
        port: site.port,
        path,
        agent: false,
        headers: {
          Host: new URL(site.origin).host,
          "Sec-Fetch-Site": "none",
          "Sec-Fetch-Dest": "document",
          ...headers
        }
      },
      (res) => {
        res.once("error", reject);
        res.once("aborted", () => {
          reject(Error("incomplete"));
        });
        res.once("end", () => {
          resolve(res.statusCode ?? 0);
        });
        res.resume();
      }
    );
    req.once("error", reject);
    req.setTimeout(3000, () => req.destroy(Error("timeout")));
    req.end();
  });
}
describe("P01 isolated gateway", () => {
  it("admits a local page only on the expected origin and releases its listener", async () => {
    let calls = 0;
    const site = await gateway(async function* () {
      await nextTurn();
      calls++;
      yield "ASSET " + Buffer.from(page).toString("base64");
    });
    try {
      const other = createServer();
      try {
        other.listen({ port: site.port, host: "127.0.0.1", exclusive: true });
        await expect(once(other, "listening")).rejects.toMatchObject({ code: "EADDRINUSE" });
      } finally {
        if (other.listening) other.close();
      }
      expect(await get(site, "/start")).toBe(200);
      expect(await get(site, "/start", { Host: new URL(site.origin).hostname })).toBe(403);
      expect(await get(site, "/start", { "Sec-Fetch-Site": "cross-site" })).toBe(403);
      expect(await get(site, "/start", { Origin: "null" })).toBe(403);
      expect(await get(site, "/other")).toBe(403);
      expect(
        await get(site, "/sample", {
          "Sec-Fetch-Site": "same-origin",
          "X-P01": "synthetic",
          Cookie: "fixture=1"
        })
      ).toBe(403);
      expect(calls).toBe(1);
    } finally {
      await site.close();
    }
    await expect(get(site, "/start")).rejects.toMatchObject({ code: "ECONNREFUSED" });
  });
  it("rejects unrecognized remote bytes and incomplete events", async () => {
    const site = await gateway(async function* ({ route }) {
      await nextTurn();
      if (route === "events") yield "EVENT first";
      else yield "ASSET " + Buffer.from("unexpected").toString("base64");
    });
    try {
      expect(await get(site, "/start")).toBe(502);
      await expect(
        get(site, "/events", { "Sec-Fetch-Site": "same-origin", "X-P01": "synthetic" })
      ).rejects.toThrow();
    } finally {
      await site.close();
    }
  });
});

describe("P05 managed listener", () => {
  it("rejects forwarding and external requests before dispatch, and changes origin on reopen", async () => {
    let served = 0;
    const start = () =>
      listenWorkbench((_req, res) => {
        served++;
        res.end("ok");
        return Promise.resolve();
      });
    const first = await start();
    try {
      for (const headers of [
        { Forwarded: "for=local" },
        { "X-Forwarded-Host": "example.invalid" },
        { "Sec-Fetch-Site": "same-site" },
        { Origin: "null" },
        { Authorization: "unused" },
        { "Proxy-Authorization": "unused" }
      ]) {
        expect(await get(first, "/start", headers)).toBe(403);
      }
      expect(served).toBe(0);
      expect(await get(first, "/start")).toBe(200);
    } finally {
      await first.close();
    }
    const next = await start();
    try {
      expect(next.id).not.toBe(first.id);
      expect(await get(next, "/start", { Host: new URL(first.origin).host })).toBe(403);
      expect(served).toBe(1);
    } finally {
      await next.close();
    }
  });
  it("aborts on shutdown and drains a late response before completing both closes", async () => {
    let notify!: () => void;
    const started = new Promise<void>((resolve) => {
      notify = resolve;
    });
    let drained = false;
    const site = await gateway(async function* ({ signal }) {
      notify();
      await once(signal, "abort");
      await nextTurn();
      drained = true;
      yield "ASSET " + Buffer.from(page).toString("base64");
    });
    const result = get(site, "/start").catch(() => 0);
    try {
      await started;
      const first = site.close();
      expect(site.close()).toBe(first);
      await first;
      expect(drained).toBe(true);
      expect(await result).toBe(0);
    } finally {
      await site.close();
    }
  });
});
