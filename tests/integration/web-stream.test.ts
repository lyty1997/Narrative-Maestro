/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：通过真实双向字节流复核协商、并发资源、错误目标、撤销与浏览器回环转接。
 */

import { once } from "node:events";
import { get as httpGet, request, type IncomingMessage } from "node:http";
import { describe, expect, it } from "vitest";
import {
  WEB_AUTHORITY,
  WEB_CHANNEL,
  WEB_DELIVERY,
  WEB_DELIVERY_VERSION,
  WEB_PROJECTS,
  WEB_ME,
  ERROR_HTTP_STATUS,
  createUuidV7,
  workbenchMedia,
  webLimit,
  workbenchApi,
  DRAFT_REQUEST_BYTES
} from "@narrative-maestro/shared";
import type { WebRoute } from "../../apps/api/src/cli/web-channel.ts";
import { listenWorkbench } from "../../scripts/native/web-listener.ts";
import { withWorkbenchLink } from "../helpers/workbench-link.ts";

describe("SSH Web", () => {
  it("写入的来源须由浏览器准确提供，根地址不能替代 Origin", async () => {
    let admitted = 0;
    const site = await listenWorkbench((_req, res) => {
      admitted++;
      res.writeHead(204).end();
      return Promise.resolve();
    });
    try {
      for (const method of ["POST", "PATCH"]) {
        for (const origin of [undefined, "null", "https://other.invalid", site.origin]) {
          const before = admitted;
          const req = request({
            host: "127.0.0.1",
            port: site.port,
            path: method === "POST" ? "/api/auth/login" : "/api/v1/chapters/" + createUuidV7() + "/draft",
            method,
            headers: {
              host: new URL(site.origin).host,
              referer: site.origin + "/",
              "sec-fetch-site": "same-origin",
              ...(origin === undefined ? {} : { origin })
            }
          });
          const reply = once(req, "response");
          req.end();
          const [res] = (await reply) as [IncomingMessage];
          res.resume();
          const valid = origin === site.origin;
          expect(res.statusCode).toBe(valid ? 204 : 403);
          expect(admitted - before).toBe(Number(valid));
        }
      }
    } finally {
      await site.close();
    }
  });
  it("rejects unlisted, encoded, absolute or ambiguous targets", () => {
    for (const path of [
      "/api/auth/dev-login",
      "/api/v1/cli-device-pairing",
      "/api/v1/projects?limit=20&limit=20",
      "/_next/static/chunks/../x.js",
      "/_next/static/chunks/%2e.js",
      "/_next/static/chunks/app.js.map",
      "//host",
      "https://host/",
      "/projects?url="
    ])
      expect(workbenchMedia(path)).toBeUndefined();
  });
  it("only permits author operations with their exact verbs, ids and query forms", () => {
    const id = createUuidV7();
    const p = "/api/v1/projects/" + id,
      c = "/api/v1/chapters/" + id;
    for (const [method, paths] of Object.entries({
      GET: [
        p + "/director/messages?limit=20&include_workspace=true",
        p + "/rules?limit=20&chapter_number=1&volume_id=" + id,
        c + "?include_content=true",
        c + "/workbench?include_adoptions=true",
        c + "/workbench?include_draft_eligibility=true",
        c + "/versions?limit=20",
        c + "/diff?base=abcd123&head=123abcd"
      ],
      POST: [
        p + "/outlines",
        p + "/chapters",
        p + "/stages/advance",
        c + "/publish",
        c + "/review-decisions",
        c + "/revert",
        c + "/generate"
      ],
      PATCH: ["/api/v1/rules/" + id, "/api/v1/outlines/" + id, c + "/draft"]
    }))
      for (const path of paths) {
        expect(workbenchApi(method, path), path).toBe(true);
        expect(workbenchApi("DELETE", path)).toBe(false);
        expect(workbenchApi(method, path + "/..")).toBe(false);
        expect(workbenchApi(method, path + "&target=x")).toBe(false);
      }
    expect(workbenchApi("POST", c + "/draft")).toBe(false);
    for (const name of ["include_adoptions", "include_draft_eligibility"]) {
      const path = c + "/workbench?" + name + "=";
      for (const suffix of [
        "",
        "false",
        "true&include_adoptions=true",
        "true&include_draft_eligibility=true",
        "true&",
        "%74rue",
        "true#x",
        "true&project_id=" + id,
        "true&include_content=true",
        "true\n"
      ])
        expect(workbenchApi("GET", path + suffix)).toBe(false);
      for (const verb of ["PATCH", "POST", "DELETE", "HEAD"])
        expect(workbenchApi(verb, path + "true")).toBe(false);
    }
    expect(workbenchApi("PATCH", c + "/publish")).toBe(false);
    expect(workbenchApi("GET", c + "/versions/HEAD")).toBe(false);
    expect(workbenchApi("POST", "/api/v1/account/author-setup")).toBe(false);
    expect(webLimit(c + "/draft")).toBe(DRAFT_REQUEST_BYTES);
    expect(webLimit(p + "/outlines")).toBe(256 * 1024);
  });
  it("multiplexes streams, blocks header injection and revokes a live session", async () => {
    const owner = {
      instance: "a",
      account: "b",
      device: "c",
      tenant: "d",
      fingerprint: "e",
      generation: "f"
    };
    let revoked = false;
    const parts: WebRoute[] = [WEB_PROJECTS, WEB_ME].map((path) => ({
      method: "GET",
      path,
      stream: false,
      async *read(signal, exchange) {
        const page = path === WEB_PROJECTS;
        exchange?.respond(page ? 200 : 401, {
          "content-type": workbenchMedia(path) ?? "",
          "content-security-policy": "default-src 'none'",
          "set-cookie": "forbidden=1"
        });
        yield await Promise.resolve(Buffer.from("first"));
        signal.throwIfAborted();
        yield Buffer.alloc(65536, 65);
      }
    }));
    const chapter = "/api/v1/chapters/" + createUuidV7();
    const eligibility = chapter + "/workbench?include_draft_eligibility=true";
    const adoptions = chapter + "/workbench?include_adoptions=true";
    let failure: { status: number; body: string } | undefined;
    parts.push({
      method: "GET",
      path: "/web-api",
      stream: false,
      async *read(_signal, exchange) {
        if (!exchange?.input || ![eligibility, adoptions].includes(exchange.input.path) || !failure)
          throw Error();
        exchange.respond(failure.status, { "content-type": "application/json" });
        yield await Promise.resolve(Buffer.from(failure.body));
      }
    });
    const patch = JSON.stringify({ text: "潮".repeat(28000) });
    let release = () => {
      return;
    };
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    parts.push({
      method: "PATCH",
      path: "/web-api",
      stream: false,
      async *read(_signal, exchange) {
        if (
          exchange?.input?.path !== chapter + "/draft" ||
          exchange.input.method !== "PATCH" ||
          exchange.input.body.toString() !== patch
        )
          throw Error();
        exchange.respond(409, { "content-type": "application/json" });
        yield await Promise.resolve(Buffer.from("{}"));
      }
    });
    parts.push({
      method: "POST",
      path: "/web-api",
      stream: false,
      async *read(_signal, exchange) {
        if (exchange?.input?.path === chapter + "/generate") {
          if (failure) {
            exchange.respond(failure.status, { "content-type": "application/json" });
            yield Buffer.from(failure.body);
            return;
          }
          exchange.respond(200, { "content-type": "text/event-stream" });
          yield Buffer.from("data: first\n\n");
          await gate;
          yield Buffer.from("data: last\n\n");
          return;
        }
        if (exchange?.input?.path !== "/api/auth/login" || exchange.input.body.toString() !== '{"test":true}')
          throw Error();
        exchange.respond(200, {
          "content-type": "application/json",
          "x-maestro-web-session": "fixture",
          "set-cookie": "private=1"
        });
        yield await Promise.resolve(Buffer.from("{}"));
      }
    });
    await withWorkbenchLink(
      parts,
      () => (revoked ? undefined : owner),
      async ({ site, channel, link }) => {
        const get = async (path: string) => {
          const req = httpGet({
            host: "127.0.0.1",
            port: site.port,
            path,
            headers: { "sec-fetch-site": "same-origin", host: new URL(site.origin).host }
          });
          const [res] = (await once(req, "response")) as [IncomingMessage];
          let size = 0;
          for await (const chunk of res) if (Buffer.isBuffer(chunk)) size += chunk.length;
          return { status: res.statusCode, size, cookie: res.headers["set-cookie"] ?? null };
        };
        const denied = (headers: Record<string, string>) =>
          new Promise<boolean>((resolve) => {
            const s = link.session.request({
              ":path": WEB_ME,
              ":authority": WEB_AUTHORITY,
              [WEB_CHANNEL]: link.channel,
              [WEB_DELIVERY]: WEB_DELIVERY_VERSION,
              "x-trace-id": createUuidV7(),
              ...headers
            });
            s.once("response", () => {
              resolve(false);
            });
            s.once("error", () => {
              resolve(true);
            });
            s.once("close", () => {
              resolve(true);
            });
            s.resume();
          });
        for (const bad of [
          { ":authority": "elsewhere" },
          { [WEB_CHANNEL]: "wrong" },
          { cookie: "forged" },
          { ":path": "/api/auth/dev-login" }
        ])
          expect(await denied(bad)).toBe(true);
        const post = request({
          host: "127.0.0.1",
          port: site.port,
          path: "/api/auth/login",
          method: "POST",
          headers: {
            "sec-fetch-site": "same-origin",
            origin: site.origin,
            host: new URL(site.origin).host,
            "content-type": "application/json",
            "content-length": "13"
          }
        });
        post.end('{"test":true}');
        const [reply] = (await once(post, "response")) as [IncomingMessage];
        reply.resume();
        expect(reply.statusCode).toBe(200);
        expect(reply.headers["x-maestro-web-session"]).toBe("fixture");
        expect(reply.headers["set-cookie"]).toBeUndefined();
        const write = async (method: string, path: string, body: string) => {
          const req = request({
            host: "127.0.0.1",
            port: site.port,
            path,
            method,
            headers: {
              "sec-fetch-site": "same-origin",
              origin: site.origin,
              host: new URL(site.origin).host,
              "content-type": "application/json",
              "content-length": String(Buffer.byteLength(body))
            }
          });
          const response = once(req, "response");
          req.end(body);
          const [res] = (await response) as [IncomingMessage];
          return res;
        };
        const statuses = new Map(Object.entries(ERROR_HTTP_STATUS).map(([code, status]) => [status, code]));
        for (const [status, error_code] of statuses) {
          failure = { status, body: JSON.stringify({ error_code, params: {} }) };
          for (const [method, path] of [
            ["POST", chapter + "/generate"],
            ["GET", adoptions],
            ["GET", eligibility]
          ] as const) {
            const result = await write(method, path, method === "POST" ? "{}" : "");
            let body = "";
            for await (const chunk of result) body += String(chunk);
            expect.soft([result.statusCode, body], method + " " + error_code).toEqual([status, failure.body]);
          }
        }
        for (const status of [202, 302, 418]) {
          failure = { status, body: "{}" };
          expect((await get(eligibility)).status).toBe(502);
        }
        failure = undefined;
        const live = await write("POST", chapter + "/generate", "{}");
        const chunks = live[Symbol.asyncIterator]();
        try {
          expect(live.headers["content-type"]).toBe("text/event-stream");
          expect((await chunks.next()).value).toEqual(Buffer.from("data: first\n\n"));
          const conflict = await write("PATCH", chapter + "/draft", patch);
          expect(conflict.statusCode).toBe(409);
          conflict.resume();
        } finally {
          release();
        }
        expect((await chunks.next()).value).toEqual(Buffer.from("data: last\n\n"));
        expect((await chunks.next()).done).toBe(true);
        const results = await Promise.all([get(WEB_PROJECTS), get(WEB_ME)]);
        expect(results).toEqual([
          { status: 200, size: 65541, cookie: null },
          { status: 401, size: 65541, cookie: null }
        ]);
        revoked = true;
        expect(await denied({})).toBe(true);
        expect(channel.signal.aborted).toBe(true);
      }
    );
  });
});
