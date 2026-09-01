/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：通过真实 Next dev rewrite 验证 cookie、JSON、CSRF/header 与渐进 SSE 的同源代理透明性。
 */

import { spawn, type ChildProcess } from "node:child_process";
import { createServer, type IncomingHttpHeaders, type IncomingMessage, type Server } from "node:http";
import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

const TRACE_ID = "018f0000-0000-7000-8000-000000000011";
const REQUEST_ID = "018f0000-0000-7000-8000-000000000012";
const IDEMPOTENCY_KEY = "chapter.generate:018f0000-0000-7000-8000-000000000013";
const NEXT_READY_TIMEOUT_MS = 30_000;
const PROCESS_STOP_TIMEOUT_MS = 8_000;

interface CapturedRequest {
  readonly method: string | undefined;
  readonly headers: IncomingHttpHeaders;
  readonly body: string;
}

interface FixtureState {
  probeRequest: CapturedRequest | undefined;
  writerRequest: CapturedRequest | undefined;
  logoutRequest: CapturedRequest | undefined;
  durable: boolean;
  readonly timers: Set<NodeJS.Timeout>;
  readonly durableSettled: Promise<void>;
  settleDurable: () => void;
}

interface RunningNext {
  readonly child: ChildProcess;
  readonly logs: { value: string };
}

function jsonEnvelope(data: unknown): string {
  return JSON.stringify({ data, meta: { request_id: REQUEST_ID, trace_id: TRACE_ID } });
}

function collectRequest(request: IncomingMessage, onComplete: (body: string) => void): void {
  const chunks: Buffer[] = [];
  request.on("data", (chunk: Buffer) => {
    chunks.push(chunk);
  });
  request.on("end", () => {
    onComplete(Buffer.concat(chunks).toString("utf8"));
  });
}

function createFixtureState(): FixtureState {
  let settleDurable = (): void => undefined;
  const durableSettled = new Promise<void>((resolvePromise) => {
    settleDurable = resolvePromise;
  });
  return {
    probeRequest: undefined,
    writerRequest: undefined,
    logoutRequest: undefined,
    durable: false,
    timers: new Set<NodeJS.Timeout>(),
    durableSettled,
    settleDurable
  };
}

function schedule(state: FixtureState, delayMs: number, callback: () => void): void {
  const timer = setTimeout(() => {
    state.timers.delete(timer);
    callback();
  }, delayMs);
  state.timers.add(timer);
}

function createUpstreamFixture(state: FixtureState): Server {
  return createServer((request, response) => {
    const path = request.url ?? "";
    if (request.method === "POST" && path === "/api/auth/dev-login") {
      collectRequest(request, () => {
        response.writeHead(200, {
          "content-type": "application/json",
          "set-cookie": [
            "nm.session=session-fixture; Path=/; HttpOnly; SameSite=Lax",
            "nm.csrf=csrf-login-fixture; Path=/; HttpOnly; SameSite=Lax"
          ]
        });
        response.end(jsonEnvelope({ user_id: "fixture-user" }));
      });
      return;
    }
    if (request.method === "GET" && path === "/api/v1/auth/me") {
      if (request.headers.cookie?.includes("nm.session=session-fixture") === true) {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(
          jsonEnvelope({
            user: {
              id: "018f0000-0000-7000-8000-000000000001",
              name: "Fixture Author",
              email: "fixture@example.test",
              image: null,
              timezone: "Asia/Shanghai"
            },
            tenant: {
              id: "018f0000-0000-7000-8000-000000000002",
              name: "Fixture Workspace",
              role: "owner",
              plan: "free"
            },
            features: { graph_builder: false, stylist: false, import_analysis: false }
          })
        );
      } else {
        response.writeHead(401, { "content-type": "application/json" });
        response.end(
          JSON.stringify({
            error_code: "auth.session_expired",
            params: {},
            request_id: REQUEST_ID,
            trace_id: TRACE_ID
          })
        );
      }
      return;
    }
    if (request.method === "POST" && path === "/api/auth/logout") {
      collectRequest(request, (body) => {
        state.logoutRequest = { method: request.method, headers: request.headers, body };
        response.writeHead(200, {
          "content-type": "application/json",
          "set-cookie": [
            "nm.session=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax",
            "nm.csrf=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax"
          ]
        });
        response.end(jsonEnvelope({ ok: true }));
      });
      return;
    }
    if (request.method === "GET" && path === "/api/auth/csrf") {
      response.writeHead(200, {
        "content-type": "application/json",
        "set-cookie": "nm.csrf=csrf-fixture; Path=/; HttpOnly; SameSite=Lax"
      });
      response.end(jsonEnvelope({ csrf_token: "csrf-fixture" }));
      return;
    }
    if (request.method === "POST" && path === "/api/v1/probe") {
      collectRequest(request, (body) => {
        state.probeRequest = { method: request.method, headers: request.headers, body };
        response.writeHead(200, { "content-type": "application/json" });
        response.end(jsonEnvelope({ ok: true }));
      });
      return;
    }
    if (request.method === "GET" && path === "/api/v1/error") {
      response.writeHead(409, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          error_code: "request.idempotency_in_progress",
          params: {},
          request_id: REQUEST_ID,
          trace_id: TRACE_ID
        })
      );
      return;
    }
    if (request.method === "POST" && path === "/api/v1/writer") {
      collectRequest(request, (body) => {
        state.writerRequest = { method: request.method, headers: request.headers, body };
        response.writeHead(200, {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache"
        });
        response.flushHeaders();
        schedule(state, 40, () => {
          if (!response.destroyed) {
            response.write('data: {"type":"progress","payload":{"stage":"streaming"}}\n\n');
          }
        });
        // durable 完成与下游连接解耦：浏览器 abort 后 fixture 仍完成，供 GET 对账验证。
        schedule(state, 180, () => {
          state.durable = true;
          state.settleDurable();
          if (!response.destroyed) {
            response.end('data: {"type":"done","payload":{"completion_status":"succeeded"}}\n\n');
          }
        });
      });
      return;
    }
    if (request.method === "GET" && path === "/api/v1/durable") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(jsonEnvelope({ status: state.durable ? "succeeded" : "running" }));
      return;
    }

    response.writeHead(404, { "content-type": "application/json" });
    response.end(JSON.stringify({ error: "fixture route not found" }));
  });
}

async function listenOnRandomPort(server: Server): Promise<number> {
  await new Promise<void>((resolvePromise, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolvePromise();
    });
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("fixture server 未取得 TCP address");
  }
  return address.port;
}

async function reservePort(): Promise<number> {
  const reservation = createServer();
  const port = await listenOnRandomPort(reservation);
  await closeServer(reservation);
  return port;
}

async function closeServer(server: Server): Promise<void> {
  if (!server.listening) return;
  await new Promise<void>((resolvePromise, reject) => {
    server.close((error) => {
      if (error === undefined) resolvePromise();
      else reject(error);
    });
  });
}

function waitForNextReady(child: ChildProcess, logs: { value: string }): Promise<void> {
  return new Promise<void>((resolvePromise, reject) => {
    let settled = false;
    const settle = (error?: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      child.off("exit", onExit);
      if (error === undefined) resolvePromise();
      else reject(error);
    };
    const onOutput = (chunk: Buffer): void => {
      logs.value = `${logs.value}${chunk.toString("utf8")}`.slice(-20_000);
      if (/Ready in|Local:\s+http/u.test(logs.value)) settle();
    };
    const onExit = (code: number | null): void => {
      settle(new Error(`Next dev 在 ready 前退出（code=${String(code)}）\n${logs.value}`));
    };
    const timeout = setTimeout(() => {
      settle(new Error(`Next dev ready 超时\n${logs.value}`));
    }, NEXT_READY_TIMEOUT_MS);
    child.stdout?.on("data", onOutput);
    child.stderr?.on("data", onOutput);
    child.once("exit", onExit);
  });
}

async function startNextDev(port: number, upstreamOrigin: string): Promise<RunningNext> {
  const webDirectory = resolve(process.cwd(), "apps/web");
  const nextCli = resolve(webDirectory, "node_modules/next/dist/bin/next");
  const childEnvironment: NodeJS.ProcessEnv = {
    ...process.env,
    NODE_ENV: "development",
    WEB_API_PROXY_TARGET: upstreamOrigin,
    NEXT_TELEMETRY_DISABLED: "1",
    NO_PROXY: "127.0.0.1,localhost",
    no_proxy: "127.0.0.1,localhost"
  };
  const child = spawn(process.execPath, [nextCli, "dev", "--hostname", "127.0.0.1", "--port", String(port)], {
    cwd: webDirectory,
    env: childEnvironment,
    shell: false,
    stdio: ["ignore", "pipe", "pipe"]
  });
  const logs = { value: "" };
  try {
    await waitForNextReady(child, logs);
  } catch (error: unknown) {
    await stopNextDev(child);
    throw error;
  }
  return { child, logs };
}

function waitForProcessExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve(true);
  }
  return new Promise<boolean>((resolvePromise) => {
    let settled = false;
    const settle = (exited: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      child.off("exit", onExit);
      resolvePromise(exited);
    };
    const onExit = (): void => {
      settle(true);
    };
    const timeout = setTimeout(() => {
      settle(false);
    }, timeoutMs);
    child.once("exit", onExit);
  });
}

async function stopNextDev(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill("SIGTERM");
  if (await waitForProcessExit(child, PROCESS_STOP_TIMEOUT_MS)) return;
  child.kill("SIGKILL");
  if (!(await waitForProcessExit(child, PROCESS_STOP_TIMEOUT_MS))) {
    throw new Error("Next dev 在 SIGKILL 后仍未收敛");
  }
}

describe("Next.js real rewrite", () => {
  it("透明传递 login cookie、CSRF/JSON/error 与渐进 SSE；abort 后 durable 终态仍可 refetch", async () => {
    const state = createFixtureState();
    const upstream = createUpstreamFixture(state);
    let next: RunningNext | undefined;
    try {
      const upstreamPort = await listenOnRandomPort(upstream);
      const nextPort = await reservePort();
      next = await startNextDev(nextPort, `http://127.0.0.1:${String(upstreamPort)}`);
      const webOrigin = `http://127.0.0.1:${String(nextPort)}`;

      const loginResponse = await fetch(`${webOrigin}/api/auth/dev-login`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: "dev@example.test", password: "fixture" })
      });
      expect(loginResponse.status).toBe(200);
      expect(loginResponse.headers.get("set-cookie")).toContain("nm.session=session-fixture");
      expect(loginResponse.headers.get("set-cookie")).toContain("nm.csrf=csrf-login-fixture");

      const authMeResponse = await fetch(`${webOrigin}/api/v1/auth/me`, {
        headers: { cookie: "nm.session=session-fixture; nm.csrf=csrf-login-fixture" }
      });
      expect(authMeResponse.status).toBe(200);
      expect(await authMeResponse.json()).toMatchObject({
        data: {
          user: { id: "018f0000-0000-7000-8000-000000000001" },
          tenant: { id: "018f0000-0000-7000-8000-000000000002" }
        }
      });

      const csrfResponse = await fetch(`${webOrigin}/api/auth/csrf`, {
        headers: { cookie: "nm.session=session-fixture" }
      });
      expect(csrfResponse.headers.get("set-cookie")).toContain("nm.csrf=csrf-fixture");
      expect(await csrfResponse.json()).toMatchObject({ data: { csrf_token: "csrf-fixture" } });

      const probeBody = JSON.stringify({ title: "same bytes" });
      const probeResponse = await fetch(`${webOrigin}/api/v1/probe`, {
        method: "POST",
        headers: {
          accept: "application/json",
          "content-type": "application/json",
          cookie: "nm.session=session-fixture; nm.csrf=csrf-fixture",
          "x-csrf-token": "csrf-fixture",
          "x-trace-id": TRACE_ID,
          "idempotency-key": IDEMPOTENCY_KEY
        },
        body: probeBody
      });
      expect(probeResponse.status).toBe(200);
      expect(probeResponse.headers.has("access-control-allow-origin")).toBe(false);
      expect(state.probeRequest).toMatchObject({ method: "POST", body: probeBody });
      expect(state.probeRequest?.headers.cookie).toBe("nm.session=session-fixture; nm.csrf=csrf-fixture");
      expect(state.probeRequest?.headers["x-csrf-token"]).toBe("csrf-fixture");
      expect(state.probeRequest?.headers["x-trace-id"]).toBe(TRACE_ID);
      expect(state.probeRequest?.headers["idempotency-key"]).toBe(IDEMPOTENCY_KEY);

      const errorResponse = await fetch(`${webOrigin}/api/v1/error`);
      expect(errorResponse.status).toBe(409);
      expect(await errorResponse.json()).toMatchObject({
        error_code: "request.idempotency_in_progress",
        request_id: REQUEST_ID,
        trace_id: TRACE_ID
      });

      const writerAbort = new AbortController();
      const writerResponse = await fetch(`${webOrigin}/api/v1/writer`, {
        method: "POST",
        headers: {
          accept: "text/event-stream",
          "content-type": "application/json",
          cookie: "nm.session=session-fixture; nm.csrf=csrf-fixture",
          "x-csrf-token": "csrf-fixture",
          "x-trace-id": TRACE_ID,
          "idempotency-key": IDEMPOTENCY_KEY
        },
        body: JSON.stringify({ mode: "draft" }),
        signal: writerAbort.signal
      });
      expect(writerResponse.headers.get("content-type")).toContain("text/event-stream");
      expect(writerResponse.body).not.toBeNull();
      if (writerResponse.body === null) throw new Error("rewrite 丢失 SSE body");
      const reader = writerResponse.body.getReader();
      const firstChunk = await reader.read();
      expect(new TextDecoder().decode(firstChunk.value)).toContain('"type":"progress"');
      expect(state.durable).toBe(false);
      writerAbort.abort();
      await reader.cancel().catch(() => {
        return undefined;
      });

      await state.durableSettled;
      const durableResponse = await fetch(`${webOrigin}/api/v1/durable`);
      expect(await durableResponse.json()).toMatchObject({ data: { status: "succeeded" } });
      expect(state.writerRequest?.headers.accept).toBe("text/event-stream");
      expect(state.writerRequest?.headers["x-trace-id"]).toBe(TRACE_ID);
      expect(state.writerRequest?.headers["idempotency-key"]).toBe(IDEMPOTENCY_KEY);

      const logoutResponse = await fetch(`${webOrigin}/api/auth/logout`, {
        method: "POST",
        headers: { cookie: "nm.session=session-fixture; nm.csrf=csrf-fixture" }
      });
      expect(logoutResponse.status).toBe(200);
      expect(logoutResponse.headers.get("set-cookie")).toContain("nm.session=; Max-Age=0");
      expect(logoutResponse.headers.get("set-cookie")).toContain("nm.csrf=; Max-Age=0");
      expect(state.logoutRequest).toMatchObject({ method: "POST", body: "" });
      expect(state.logoutRequest?.headers.cookie).toBe("nm.session=session-fixture; nm.csrf=csrf-fixture");

      const anonymousMe = await fetch(`${webOrigin}/api/v1/auth/me`);
      expect(anonymousMe.status).toBe(401);
      expect(await anonymousMe.json()).toMatchObject({ error_code: "auth.session_expired" });
    } finally {
      for (const timer of state.timers) clearTimeout(timer);
      state.timers.clear();
      if (next !== undefined) await stopNextDev(next.child);
      await closeServer(upstream);
    }
  }, 60_000);
});
