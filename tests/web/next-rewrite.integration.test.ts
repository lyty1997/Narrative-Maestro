// @vitest-environment jsdom

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：通过真实 Next dev rewrite 验证传输透明性、应用就绪握手与 Projects Hub 最短集成链。
 */

import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import {
  createServer,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type Server,
  type ServerResponse
} from "node:http";
import { resolve } from "node:path";

import { act, cleanup, render, screen, waitFor, within, type RenderResult } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { createElement, useCallback, useEffect, useReducer, type ReactElement } from "react";
import { describe, expect, it, vi } from "vitest";

import ProjectsLayout from "../../apps/web/app/projects/layout.tsx";
import ProjectsPage from "../../apps/web/app/projects/page.tsx";
import { SessionQueryClientProvider } from "../../apps/web/app/providers.tsx";
import { disposeDefaultAuthEpochCoordinator } from "../../apps/web/src/api/browser-auth-epoch-platform.ts";
import { createAppQueryClient } from "../../apps/web/src/api/query-policy.ts";
import {
  createSessionQueryClientOwner,
  type SessionQueryClientOwner
} from "../../apps/web/src/api/session-query-client.ts";
import { LoginScreen } from "../../apps/web/src/features/auth/components.tsx";
import { AuthSessionProvider } from "../../apps/web/src/features/auth/provider.tsx";
import { WorkspaceShell } from "../../apps/web/src/features/workspace/workspace-shell.tsx";
import { nextOriginFromLogs, prepareTestWebApp, testWebAppParent } from "../../scripts/lib/next-options.mjs";

const navigation = vi.hoisted(() => {
  const state: {
    pathname: string;
    search: string;
    onNavigate: ((href: string) => void) | undefined;
  } = {
    pathname: "/projects",
    search: "",
    onNavigate: undefined
  };
  const push = vi.fn<(href: string) => void>((href) => {
    state.onNavigate?.(href);
  });
  const replace = vi.fn<(href: string) => void>((href) => {
    state.onNavigate?.(href);
  });
  return { state, push, replace, router: { push, replace } };
});
vi.mock("../../apps/web/src/api/navigation.ts", () => ({
  useAppPathname: () => navigation.state.pathname,
  useAppRouter: () => navigation.router
}));

const TRACE_ID = "018f0000-0000-7000-8000-000000000011";
const REQUEST_ID = "018f0000-0000-7000-8000-000000000012";
const IDEMPOTENCY_KEY = "chapter.generate:018f0000-0000-7000-8000-000000000013";
const PROJECT_ID = "018f0000-0000-7000-8000-000000000014";
const PROJECT_TITLE = "长夜将明";
const PROJECT_UPDATED_AT = "2026-09-01T16:30:00.000Z";
const NEXT_READY_MARKER = "narrative-maestro-next-ready-v1";
const NEXT_READY_TIMEOUT_MS = 30_000;
const NEXT_READY_PROBE_TIMEOUT_MS = 1_000;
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
  readonly projectCreateRequests: CapturedRequest[];
  readonly projectDetailRequests: CapturedRequest[];
  projectListRequests: number;
  readyProbeRequests: number;
  cliRequests: number;
  anonymousAuthMeRequests: number;
  authenticatedAuthMeRequests: number;
  loginRequests: number;
  createdProject: boolean;
  pendingProjectCreateResponse: ServerResponse | undefined;
  completeProjectCreate: () => Promise<void>;
  durable: boolean;
  readonly timers: Set<NodeJS.Timeout>;
  readonly durableSettled: Promise<void>;
  settleDurable: () => void;
}

interface RunningNext {
  readonly child: ChildProcess;
  readonly appDirectory: string;
  readonly logs: { value: string };
  readonly origin: string;
}

function jsonEnvelope(data: unknown): string {
  return JSON.stringify({ data, meta: { request_id: REQUEST_ID, trace_id: TRACE_ID } });
}

function projectResource(): Readonly<Record<string, unknown>> {
  return {
    id: PROJECT_ID,
    title: PROJECT_TITLE,
    template_id: "xuanhuan",
    status: "INSPIRATION",
    guidance_level: "balanced",
    auto_advance: false,
    git_repo_ready: true,
    model_preferences: {},
    style_config: {},
    monthly_cost_limit_microunits: 30_000_000,
    currency: "CNY",
    created_at: PROJECT_UPDATED_AT,
    updated_at: PROJECT_UPDATED_AT
  };
}

function projectListEnvelope(state: FixtureState): string {
  return JSON.stringify({
    data: state.createdProject
      ? [
          {
            id: PROJECT_ID,
            title: PROJECT_TITLE,
            status: "INSPIRATION",
            updated_at: PROJECT_UPDATED_AT
          }
        ]
      : [],
    page: { cursor: null, next_cursor: null, limit: 20, has_more: false },
    meta: { request_id: REQUEST_ID, trace_id: TRACE_ID }
  });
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

function responseHasSettled(response: ServerResponse): boolean {
  return response.closed || response.writableFinished;
}

function responseCanWrite(response: ServerResponse): boolean {
  return !response.destroyed && !response.closed && !response.writableEnded;
}

function responseOperationError(reason: unknown): Error {
  return reason instanceof Error ? reason : new Error("Deferred response operation 失败", { cause: reason });
}

function sendFixtureResponse(response: ServerResponse, statusCode: number, body: string): Promise<void> {
  if (responseHasSettled(response)) return Promise.resolve();
  return new Promise<void>((resolvePromise, reject) => {
    let settled = false;
    let failure: Error | undefined;
    const removeListeners = (): void => {
      response.off("finish", onFinish);
      response.off("close", onClose);
      response.off("error", onError);
    };
    const settle = (): void => {
      if (settled) return;
      settled = true;
      removeListeners();
      if (failure === undefined) resolvePromise();
      else reject(failure);
    };
    const onFinish = (): void => {
      settle();
    };
    const onClose = (): void => {
      settle();
    };
    const onError = (reason: unknown): void => {
      failure ??= responseOperationError(reason);
      if (responseHasSettled(response)) settle();
    };

    response.once("finish", onFinish);
    response.once("close", onClose);
    response.once("error", onError);
    // close/finish 可能发生在首次检查与 listener 注册之间，终态快照必须复检。
    if (responseHasSettled(response)) {
      settle();
      return;
    }
    // destroyed 只表示不能继续写；真正 settlement 仍等待后续 close。
    if (!responseCanWrite(response)) return;

    try {
      response.writeHead(statusCode, { "content-type": "application/json" });
      response.end(body);
    } catch (reason: unknown) {
      failure = responseOperationError(reason);
      if (!response.destroyed) response.destroy();
      if (responseHasSettled(response)) settle();
    }
  });
}

function createFixtureState(): FixtureState {
  let settleDurable = (): void => undefined;
  const durableSettled = new Promise<void>((resolvePromise) => {
    settleDurable = resolvePromise;
  });
  const state: FixtureState = {
    probeRequest: undefined,
    writerRequest: undefined,
    logoutRequest: undefined,
    projectCreateRequests: [],
    projectDetailRequests: [],
    projectListRequests: 0,
    readyProbeRequests: 0,
    cliRequests: 0,
    anonymousAuthMeRequests: 0,
    authenticatedAuthMeRequests: 0,
    loginRequests: 0,
    createdProject: false,
    pendingProjectCreateResponse: undefined,
    completeProjectCreate: () => {
      const response = state.pendingProjectCreateResponse;
      if (response === undefined) return Promise.resolve();
      state.pendingProjectCreateResponse = undefined;
      state.createdProject = true;
      return sendFixtureResponse(response, 201, jsonEnvelope(projectResource()));
    },
    durable: false,
    timers: new Set<NodeJS.Timeout>(),
    durableSettled,
    settleDurable
  };
  return state;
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
    if (path.startsWith("/api/cli/")) state.cliRequests += 1;
    if (request.method === "GET" && path === "/api/v1/ready-probe") {
      state.readyProbeRequests += 1;
      response.writeHead(200, { "content-type": "application/json" });
      response.end(jsonEnvelope({ marker: NEXT_READY_MARKER }));
      return;
    }
    if (request.method === "POST" && path === "/api/auth/dev-login") {
      collectRequest(request, () => {
        state.loginRequests += 1;
        response.writeHead(200, {
          "content-type": "application/json",
          "set-cookie": [
            "nm.session=session-fixture; Path=/; HttpOnly; SameSite=Lax",
            "nm.csrf=csrf-login-fixture; Path=/; HttpOnly; SameSite=Lax"
          ]
        });
        response.end(jsonEnvelope({ user_id: "018f0000-0000-7000-8000-000000000001" }));
      });
      return;
    }
    if (request.method === "GET" && path === "/api/v1/auth/me") {
      if (request.headers.cookie?.includes("nm.session=session-fixture") === true) {
        state.authenticatedAuthMeRequests += 1;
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
        state.anonymousAuthMeRequests += 1;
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
    if (request.method === "GET" && path.startsWith("/api/v1/projects?")) {
      state.projectListRequests += 1;
      if (request.headers.cookie?.includes("nm.session=session-fixture") !== true) {
        response.writeHead(401, { "content-type": "application/json" });
        response.end(
          JSON.stringify({
            error_code: "auth.session_expired",
            params: {},
            request_id: REQUEST_ID,
            trace_id: TRACE_ID
          })
        );
        return;
      }
      response.writeHead(200, { "content-type": "application/json" });
      response.end(projectListEnvelope(state));
      return;
    }
    if (request.method === "GET" && path === `/api/v1/projects/${PROJECT_ID}`) {
      state.projectDetailRequests.push({
        method: request.method,
        headers: request.headers,
        body: ""
      });
      if (request.headers.cookie?.includes("nm.session=session-fixture") !== true) {
        response.writeHead(401, { "content-type": "application/json" });
        response.end(
          JSON.stringify({
            error_code: "auth.session_expired",
            params: {},
            request_id: REQUEST_ID,
            trace_id: TRACE_ID
          })
        );
        return;
      }
      response.writeHead(200, { "content-type": "application/json" });
      response.end(jsonEnvelope(projectResource()));
      return;
    }
    if (request.method === "POST" && path === "/api/v1/projects") {
      if (request.headers.cookie?.includes("nm.session=session-fixture") !== true) {
        response.writeHead(401, { "content-type": "application/json" });
        response.end(
          JSON.stringify({
            error_code: "auth.session_expired",
            params: {},
            request_id: REQUEST_ID,
            trace_id: TRACE_ID
          })
        );
        return;
      }
      if (request.headers["x-csrf-token"] !== "csrf-fixture") {
        response.writeHead(403, { "content-type": "application/json" });
        response.end(
          JSON.stringify({
            error_code: "auth.csrf_invalid",
            params: {},
            request_id: REQUEST_ID,
            trace_id: TRACE_ID
          })
        );
        return;
      }
      const duplicateCreate =
        state.pendingProjectCreateResponse !== undefined || state.projectCreateRequests.length > 0;
      // response 一进入 deferred route 就登记；不能等 request body end 后才暴露给 teardown。
      if (!duplicateCreate) state.pendingProjectCreateResponse = response;
      collectRequest(request, (body) => {
        state.projectCreateRequests.push({ method: request.method, headers: request.headers, body });
        if (duplicateCreate) {
          if (!responseCanWrite(response)) return;
          response.writeHead(409, { "content-type": "application/json" });
          response.end(
            JSON.stringify({
              error_code: "request.idempotency_in_progress",
              params: {},
              request_id: REQUEST_ID,
              trace_id: TRACE_ID
            })
          );
        }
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
    if (request.method === "POST" && path === `/api/v1/projects/${PROJECT_ID}/director/messages`) {
      response.writeHead(503, {
        "content-type": "application/json",
        "x-director-idempotency-status": "failed_final"
      });
      response.end(
        JSON.stringify({
          error_code: "llm.gateway_circuit_tripped",
          params: {},
          request_id: REQUEST_ID,
          trace_id: TRACE_ID
        })
      );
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

async function closeServer(server: Server): Promise<void> {
  if (!server.listening) return;
  const closed = new Promise<void>((resolvePromise, reject) => {
    server.close((error) => {
      if (error === undefined) resolvePromise();
      else reject(error);
    });
  });
  // 先 close 停止接单，再终止 fixture 遗留 keep-alive/SSE connection。
  server.closeAllConnections();
  await closed;
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function probeNextReady(origin: string): Promise<boolean> {
  const response = await fetch(`${origin}/api/v1/ready-probe`, {
    signal: AbortSignal.timeout(NEXT_READY_PROBE_TIMEOUT_MS)
  });
  if (response.status !== 200) return false;
  const body: unknown = await response.json();
  return isRecord(body) && isRecord(body["data"]) && body["data"]["marker"] === NEXT_READY_MARKER;
}

async function waitForNextReady(
  child: ChildProcess,
  logs: { value: string },
  spawnError: () => Error | undefined
): Promise<string> {
  const deadline = Date.now() + NEXT_READY_TIMEOUT_MS;
  let lastProbeError: unknown;
  while (Date.now() < deadline) {
    const childError = spawnError();
    if (childError !== undefined) {
      throw new Error(`Next dev 启动失败\n${logs.value}`, { cause: childError });
    }
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(
        `Next dev 在应用级 ready probe 前退出（code=${String(child.exitCode)} signal=${String(child.signalCode)})\n${logs.value}`
      );
    }
    const origin = nextOriginFromLogs(logs.value);
    if (origin !== undefined) {
      try {
        if (await probeNextReady(origin)) return origin;
        lastProbeError = new Error("ready probe 未返回预期 marker");
      } catch (error: unknown) {
        lastProbeError = error;
      }
    }
    await new Promise<void>((resolvePromise) => {
      setTimeout(resolvePromise, 100);
    });
  }
  throw new Error(`Next dev 应用级 ready probe 超时\n${logs.value}`, {
    cause: lastProbeError
  });
}

async function startNextDev(upstreamOrigin: string): Promise<RunningNext> {
  const webDirectory = resolve(process.cwd(), "apps/web");
  const nextCli = resolve(webDirectory, "node_modules/next/dist/bin/next");
  const parent = testWebAppParent(process.cwd());
  await mkdir(parent, { recursive: true });
  const appDirectory = await mkdtemp(resolve(parent, "rewrite-"));
  try {
    await prepareTestWebApp(webDirectory, appDirectory);
  } catch (error) {
    await rm(appDirectory, { recursive: true });
    throw error;
  }
  const childEnvironment: NodeJS.ProcessEnv = {
    ...process.env,
    NODE_ENV: "development",
    WEB_API_PROXY_TARGET: upstreamOrigin,
    NEXT_TELEMETRY_DISABLED: "1",
    NO_PROXY: "127.0.0.1,localhost",
    no_proxy: "127.0.0.1,localhost"
  };
  const child = spawn(process.execPath, [nextCli, "dev", "--hostname", "127.0.0.1", "--port", "0"], {
    cwd: appDirectory,
    env: childEnvironment,
    shell: false,
    stdio: ["ignore", "pipe", "pipe"]
  });
  const logs = { value: "" };
  let childError: Error | undefined;
  const onOutput = (chunk: Buffer): void => {
    logs.value = `${logs.value}${chunk.toString("utf8")}`.slice(-20_000);
  };
  child.stdout.on("data", onOutput);
  child.stderr.on("data", onOutput);
  child.once("error", (error) => {
    childError = error;
  });
  try {
    const origin = await waitForNextReady(child, logs, () => childError);
    return { child, appDirectory, logs, origin };
  } catch (error: unknown) {
    try {
      await stopNextProcessAndRemoveApp(child, appDirectory);
    } catch (cleanupError: unknown) {
      throw new AggregateError([error, cleanupError], "Next dev 启动失败且隔离资源清理失败");
    }
    throw error;
  }
}

async function stopNextProcessAndRemoveApp(child: ChildProcess, appDirectory: string): Promise<void> {
  const failures: unknown[] = [];
  let stopped = false;
  try {
    await stopNextDev(child);
    stopped = true;
  } catch (error: unknown) {
    failures.push(error);
  }
  if (stopped) {
    try {
      await rm(appDirectory, { recursive: true });
    } catch (error: unknown) {
      failures.push(error);
    }
  }
  if (failures.length > 0) {
    throw new AggregateError(failures, "Next dev 进程或隔离应用目录清理失败");
  }
}

async function stopRunningNext(next: RunningNext): Promise<void> {
  await stopNextProcessAndRemoveApp(next.child, next.appDirectory);
}

function waitForProcessClose(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (
    (child.exitCode !== null || child.signalCode !== null) &&
    child.stdout?.readableEnded === true &&
    child.stderr?.readableEnded === true
  ) {
    return Promise.resolve(true);
  }
  return new Promise<boolean>((resolvePromise) => {
    let settled = false;
    const settle = (exited: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      child.off("close", onClose);
      resolvePromise(exited);
    };
    const onClose = (): void => {
      settle(true);
    };
    const timeout = setTimeout(() => {
      settle(false);
    }, timeoutMs);
    child.once("close", onClose);
  });
}

async function stopNextDev(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    if (await waitForProcessClose(child, PROCESS_STOP_TIMEOUT_MS)) return;
    throw new Error("Next dev 已 exit 但 stdio/close 未在期限内收敛");
  }
  child.kill("SIGTERM");
  if (await waitForProcessClose(child, PROCESS_STOP_TIMEOUT_MS)) return;
  child.kill("SIGKILL");
  if (!(await waitForProcessClose(child, PROCESS_STOP_TIMEOUT_MS))) {
    throw new Error("Next dev 在 SIGKILL 后仍未收敛");
  }
}

interface CookieJar {
  readonly applyResponse: (response: Response) => void;
  readonly header: () => string;
}

function responseSetCookies(headers: Headers): readonly string[] {
  const rawGetter: unknown = Reflect.get(headers, "getSetCookie");
  if (typeof rawGetter === "function") {
    const rawCookies: unknown = Reflect.apply(rawGetter, headers, []);
    if (Array.isArray(rawCookies) && rawCookies.every((cookie) => typeof cookie === "string")) {
      return rawCookies;
    }
  }
  const combined = headers.get("set-cookie");
  return combined === null ? [] : combined.split(/,(?=\s*nm\.)/u);
}

function createCookieJar(): CookieJar {
  const cookies = new Map<string, string>();
  return {
    applyResponse(response): void {
      for (const rawCookie of responseSetCookies(response.headers)) {
        const pair = rawCookie.split(";", 1)[0];
        if (pair === undefined) continue;
        const separator = pair.indexOf("=");
        if (separator <= 0) continue;
        const name = pair.slice(0, separator).trim();
        const value = pair.slice(separator + 1).trim();
        if (/;\s*Max-Age=0(?:;|$)/iu.test(rawCookie)) cookies.delete(name);
        else cookies.set(name, value);
      }
    },
    header(): string {
      return [...cookies].map(([name, value]) => `${name}=${value}`).join("; ");
    }
  };
}

function installRewriteFetchBridge(
  webOrigin: string,
  cookieJar: CookieJar,
  relativeRequests: string[]
): () => void {
  const nativeFetch = globalThis.fetch;
  const bridge: typeof fetch = async (input, init) => {
    const path = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (!path.startsWith("/api/")) {
      throw new Error(`Web client 只能向同源相对 /api/* 发请求，实得 ${path}`);
    }
    relativeRequests.push(path);
    const headers = new Headers(init?.headers);
    const cookieHeader = cookieJar.header();
    if (cookieHeader.length > 0) headers.set("cookie", cookieHeader);
    const response = await nativeFetch(`${webOrigin}${path}`, { ...init, headers });
    cookieJar.applyResponse(response);
    return response;
  };
  vi.stubGlobal("fetch", bridge);
  return () => {
    vi.unstubAllGlobals();
  };
}

function installImmediateWebLocks(): () => void {
  const previous = Object.getOwnPropertyDescriptor(window.navigator, "locks");
  Object.defineProperty(window.navigator, "locks", {
    configurable: true,
    value: {
      request: (
        _name: string,
        _options: LockOptions,
        operation: (lock: Lock | null) => Promise<unknown>
      ): Promise<unknown> => operation(null)
    }
  });
  return () => {
    if (previous === undefined) {
      Reflect.deleteProperty(window.navigator, "locks");
    } else {
      Object.defineProperty(window.navigator, "locks", previous);
    }
  };
}

function setNavigationLocation(href: string): void {
  const location = new URL(href, "http://narrative-maestro.test");
  navigation.state.pathname = location.pathname;
  navigation.state.search = location.search;
  window.history.replaceState({}, "", `${location.pathname}${location.search}`);
}

function IntegrationRouter(): ReactElement {
  const [, forceRender] = useReducer((revision: number) => revision + 1, 0);
  const navigate = useCallback((href: string): void => {
    setNavigationLocation(href);
    forceRender();
  }, []);
  navigation.state.onNavigate = navigate;
  useEffect(() => {
    return () => {
      if (navigation.state.onNavigate === navigate) navigation.state.onNavigate = undefined;
    };
  }, [navigate]);

  if (navigation.state.pathname === "/login") {
    const nextPath = new URLSearchParams(navigation.state.search).get("next");
    return createElement(LoginScreen, { nextPath });
  }
  if (navigation.state.pathname === "/projects") {
    return createElement(ProjectsLayout, {
      children: createElement(ProjectsPage)
    });
  }
  if (navigation.state.pathname === `/projects/${PROJECT_ID}/inspiration`) {
    return createElement(ProjectsLayout, {
      children: createElement(WorkspaceShell, {
        projectId: PROJECT_ID,
        children: createElement("section", { "aria-label": "Inspiration mount slot" }, "灵感业务插槽")
      })
    });
  }
  return createElement("main");
}

function ProjectIntegrationApp({ owner }: Readonly<{ owner: SessionQueryClientOwner }>): ReactElement {
  return createElement(AuthSessionProvider, {
    queryClientOwner: owner,
    children: createElement(SessionQueryClientProvider, {
      owner,
      children: createElement(IntegrationRouter)
    })
  });
}

async function cleanupIntegrationResources(
  owners: readonly SessionQueryClientOwner[],
  view: RenderResult | undefined
): Promise<void> {
  const failures: unknown[] = [];
  try {
    view?.unmount();
  } catch (error: unknown) {
    failures.push(error);
  }
  for (const owner of owners) {
    try {
      owner.getSnapshot().client.clear();
    } catch (error: unknown) {
      failures.push(error);
    }
  }
  try {
    await disposeDefaultAuthEpochCoordinator();
  } catch (error: unknown) {
    failures.push(error);
  }
  try {
    cleanup();
    window.localStorage.clear();
    setNavigationLocation("/");
    navigation.state.onNavigate = undefined;
  } catch (error: unknown) {
    failures.push(error);
  }
  if (failures.length > 0) {
    throw new AggregateError(failures, "Projects Hub integration React/Auth/Query 资源清理失败");
  }
}

interface CapturedFailure {
  readonly reason: unknown;
}

function throwCollectedFailures(
  primaryFailure: CapturedFailure | undefined,
  cleanupFailures: readonly unknown[],
  message: string
): void {
  const failures =
    primaryFailure === undefined ? [...cleanupFailures] : [primaryFailure.reason, ...cleanupFailures];
  if (failures.length === 0) return;
  if (failures.length === 1) {
    const failure = failures[0];
    if (failure instanceof Error) throw failure;
    throw new Error(message, { cause: failure });
  }
  throw new AggregateError(failures, message);
}

async function cleanupNetworkResources(
  next: RunningNext | undefined,
  upstream: Server,
  message: string
): Promise<void> {
  const failures: unknown[] = [];
  if (next !== undefined) {
    try {
      await stopRunningNext(next);
    } catch (error: unknown) {
      failures.push(error);
    }
  }
  try {
    await closeServer(upstream);
  } catch (error: unknown) {
    failures.push(error);
  }
  if (failures.length > 0) throw new AggregateError(failures, message);
}

class ServerResponseDouble extends EventEmitter {
  closed: boolean;
  destroyed: boolean;
  writableEnded: boolean;
  writableFinished: boolean;
  readonly writeHead: ReturnType<typeof vi.fn>;
  readonly end: ReturnType<typeof vi.fn>;
  readonly destroy: ReturnType<typeof vi.fn>;

  constructor(
    initial: Readonly<{
      closed?: boolean;
      destroyed?: boolean;
      writableFinished?: boolean;
      writeError?: Error;
    }> = {}
  ) {
    super();
    this.closed = initial.closed ?? false;
    this.destroyed = initial.destroyed ?? false;
    this.writableEnded = initial.writableFinished ?? false;
    this.writableFinished = initial.writableFinished ?? false;
    this.writeHead = vi.fn(() => {
      if (initial.writeError !== undefined) throw initial.writeError;
    });
    this.end = vi.fn(() => {
      this.writableEnded = true;
      queueMicrotask(() => {
        this.writableFinished = true;
        this.emit("finish");
      });
    });
    this.destroy = vi.fn(() => {
      if (this.destroyed) return;
      this.destroyed = true;
      queueMicrotask(() => {
        this.closed = true;
        this.emit("close");
      });
    });
    if (this.destroyed && !this.closed && !this.writableFinished) {
      queueMicrotask(() => {
        this.closed = true;
        this.emit("close");
      });
    }
  }

  asServerResponse(): ServerResponse {
    return this as unknown as ServerResponse;
  }
}

async function settleWithin(operation: Promise<void>, timeoutMs = 250): Promise<void> {
  let timeout: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      operation,
      new Promise<never>((_resolvePromise, reject) => {
        timeout = setTimeout(() => {
          reject(new Error(`fixture operation 未在 ${String(timeoutMs)}ms 内结算`));
        }, timeoutMs);
      })
    ]);
  } finally {
    if (timeout !== undefined) clearTimeout(timeout);
  }
}

describe("Deferred Project create response settlement", () => {
  it.each([
    ["closed", { closed: true }],
    ["destroyed-before-close", { destroyed: true }],
    ["writableFinished", { writableFinished: true }]
  ] as const)("response 已 %s 时立即或在 close 后结算且不重复写入", async (_state, initial) => {
    const response = new ServerResponseDouble(initial);

    await settleWithin(sendFixtureResponse(response.asServerResponse(), 201, "{}"));

    expect(response.writeHead).not.toHaveBeenCalled();
    expect(response.end).not.toHaveBeenCalled();
  });

  it("close 早于 complete 时也立即结算", async () => {
    const response = new ServerResponseDouble();
    const state = createFixtureState();
    state.pendingProjectCreateResponse = response.asServerResponse();
    response.destroyed = true;
    response.closed = true;
    response.emit("close");

    await settleWithin(state.completeProjectCreate());

    expect(state.createdProject).toBe(true);
    expect(state.pendingProjectCreateResponse).toBeUndefined();
    expect(response.writeHead).not.toHaveBeenCalled();
    expect(response.end).not.toHaveBeenCalled();
  });

  it("writeHead 同步异常进入可等待 operation，并等待异步 close", async () => {
    const response = new ServerResponseDouble({ writeError: new Error("fixture write failed") });

    await expect(settleWithin(sendFixtureResponse(response.asServerResponse(), 201, "{}"))).rejects.toThrow(
      "fixture write failed"
    );

    expect(response.destroy).toHaveBeenCalledTimes(1);
    expect(response.closed).toBe(true);
  });
});

describe("Next.js real rewrite", () => {
  it("透明传递 login cookie、CSRF/JSON/error 与渐进 SSE；abort 后 durable 终态仍可 refetch", async () => {
    const state = createFixtureState();
    const upstream = createUpstreamFixture(state);
    let next: RunningNext | undefined;
    let primaryFailure: CapturedFailure | undefined;
    try {
      const upstreamPort = await listenOnRandomPort(upstream);
      next = await startNextDev(`http://127.0.0.1:${String(upstreamPort)}`);
      const webOrigin = next.origin;
      expect(state.readyProbeRequests).toBeGreaterThan(0);

      // 上游对未知路径也回 404，必须另外核实请求从未到达该进程。
      const cli = await fetch(`${webOrigin}/api/cli/v1/status`, { redirect: "manual" });
      await cli.body?.cancel();
      expect(state.cliRequests).toBe(0);
      expect(cli.status).toBe(404);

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

      const directorReplay = await fetch(`${webOrigin}/api/v1/projects/${PROJECT_ID}/director/messages`, {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": IDEMPOTENCY_KEY },
        body: "{}"
      });
      expect(directorReplay.status).toBe(503);
      expect(directorReplay.headers.get("X-Director-Idempotency-Status")).toBe("failed_final");
      expect(await directorReplay.json()).toMatchObject({ error_code: "llm.gateway_circuit_tripped" });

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
    } catch (error: unknown) {
      primaryFailure = { reason: error };
    }
    for (const timer of state.timers) clearTimeout(timer);
    state.timers.clear();
    const cleanupFailures: unknown[] = [];
    try {
      await cleanupNetworkResources(next, upstream, "Next rewrite transport 资源清理失败");
    } catch (error: unknown) {
      cleanupFailures.push(error);
    }
    throwCollectedFailures(primaryFailure, cleanupFailures, "Next rewrite transport 验证或资源清理失败");
  }, 60_000);

  it("anonymous 经真实 rewrite 登录后完成 empty→create→精确入口，fresh remount 只保留一行", async () => {
    const state = createFixtureState();
    const upstream = createUpstreamFixture(state);
    const owners: SessionQueryClientOwner[] = [];
    const relativeRequests: string[] = [];
    const cookieJar = createCookieJar();
    let next: RunningNext | undefined;
    let view: RenderResult | undefined;
    let restoreFetch: (() => void) | undefined;
    let restoreLocks: (() => void) | undefined;
    let primaryFailure: CapturedFailure | undefined;
    try {
      const upstreamPort = await listenOnRandomPort(upstream);
      next = await startNextDev(`http://127.0.0.1:${String(upstreamPort)}`);
      expect(state.readyProbeRequests).toBeGreaterThan(0);
      const projectsRouteResponse = await fetch(`${next.origin}/projects`);
      expect(projectsRouteResponse.status).toBe(200);
      const projectsRouteHtml = await projectsRouteResponse.text();
      expect(projectsRouteHtml).toContain("正在验证登录状态");
      expect(projectsRouteHtml).not.toContain("创作项目");

      const workspaceDefaultResponse = await fetch(`${next.origin}/projects/${PROJECT_ID.toUpperCase()}`, {
        redirect: "manual"
      });
      // 父 AuthGate 已开始 streaming 时，Next 把 server redirect interrupt 注入 RSC/HTML，HTTP 状态保持 200。
      expect(workspaceDefaultResponse.status).toBe(200);
      expect(workspaceDefaultResponse.headers.get("location")).toBeNull();
      const workspaceDefaultHtml = await workspaceDefaultResponse.text();
      expect(workspaceDefaultHtml).toContain("NEXT_REDIRECT");
      expect(workspaceDefaultHtml).toContain(`/projects/${PROJECT_ID}/inspiration`);
      const workspaceAnchorResponse = await fetch(`${next.origin}/projects/${PROJECT_ID}/inspiration`, {
        redirect: "manual"
      });
      expect(workspaceAnchorResponse.status).toBe(200);
      const workspaceAnchorHtml = await workspaceAnchorResponse.text();
      expect(workspaceAnchorHtml).toContain("正在验证登录状态");
      expect(workspaceAnchorHtml).toContain("InspirationWorkspace");
      expect(workspaceAnchorHtml).toContain("StageAdvanceWorkspace");
      expect(workspaceAnchorHtml).not.toContain("workspace-inspiration-title");
      expect(workspaceAnchorHtml).not.toContain("把灵感聊成故事");
      const invalidWorkspaceResponse = await fetch(`${next.origin}/projects/not-a-uuid`, {
        redirect: "manual"
      });
      expect(invalidWorkspaceResponse.status).toBe(200);
      const invalidWorkspaceHtml = await invalidWorkspaceResponse.text();
      expect(invalidWorkspaceHtml).toContain("NEXT_HTTP_ERROR_FALLBACK;404");
      expect(invalidWorkspaceHtml).toContain("404: This page could not be found.");
      for (const hiddenSegment of ["settings", "knowledge-graph", "import-analysis", "stylist"]) {
        const hiddenResponse = await fetch(`${next.origin}/projects/${PROJECT_ID}/${hiddenSegment}`, {
          redirect: "manual"
        });
        expect(hiddenResponse.status).toBe(404);
        expect(await hiddenResponse.text()).not.toContain("敬请期待");
      }

      await disposeDefaultAuthEpochCoordinator();
      window.localStorage.clear();
      restoreLocks = installImmediateWebLocks();
      navigation.push.mockClear();
      navigation.replace.mockClear();
      setNavigationLocation("/projects");
      restoreFetch = installRewriteFetchBridge(next.origin, cookieJar, relativeRequests);

      const firstOwner = createSessionQueryClientOwner(() => createAppQueryClient("browser"));
      owners.push(firstOwner);
      view = render(createElement(ProjectIntegrationApp, { owner: firstOwner }));

      await waitFor(() => {
        expect(navigation.replace).toHaveBeenCalledWith("/login?next=%2Fprojects");
        expect(screen.getByRole("heading", { name: "开发环境登录" })).toBeVisible();
      });
      expect(state.anonymousAuthMeRequests).toBeGreaterThan(0);
      expect(state.projectListRequests).toBe(0);
      expect(state.projectCreateRequests).toHaveLength(0);
      expect(state.projectDetailRequests).toHaveLength(0);
      expect(screen.queryByRole("heading", { name: "创作项目" })).not.toBeInTheDocument();

      const user = userEvent.setup();
      await user.type(screen.getByLabelText("邮箱"), "dev@example.test");
      await user.type(screen.getByLabelText("密码"), "fixture-password");
      await user.click(screen.getByRole("button", { name: "登录" }));

      await waitFor(() => {
        expect(navigation.state.pathname).toBe("/projects");
        expect(screen.getByText("从第一个故事开始")).toBeVisible();
      });
      expect(state.loginRequests).toBe(1);
      expect(state.authenticatedAuthMeRequests).toBeGreaterThan(0);
      expect(state.projectListRequests).toBeGreaterThan(0);
      expect(screen.queryByRole("list", { name: "项目列表" })).not.toBeInTheDocument();

      await user.type(screen.getByLabelText("项目标题"), PROJECT_TITLE);
      await user.click(screen.getByRole("button", { name: "创建项目" }));
      await waitFor(() => {
        expect(state.projectCreateRequests).toHaveLength(1);
        expect(screen.getByRole("button", { name: "正在创建…" })).toBeDisabled();
      });
      expect(navigation.state.pathname).toBe("/projects");
      expect(navigation.push).not.toHaveBeenCalled();
      expect(screen.queryByRole("link", { name: `进入项目：${PROJECT_TITLE}` })).not.toBeInTheDocument();

      const createRequest = state.projectCreateRequests[0];
      if (createRequest === undefined) throw new Error("Project create fixture 未捕获请求");
      let createBody: unknown;
      try {
        createBody = JSON.parse(createRequest.body);
      } catch (cause: unknown) {
        throw new Error("Project create 请求体不是合法 JSON", { cause });
      }
      expect(createBody).toEqual({
        title: PROJECT_TITLE,
        template_id: "xuanhuan",
        guidance_level: "balanced",
        auto_advance: false
      });
      expect(createRequest.headers.cookie).toContain("nm.session=session-fixture");
      expect(createRequest.headers.cookie).toContain("nm.csrf=csrf-fixture");
      expect(createRequest.headers["x-csrf-token"]).toBe("csrf-fixture");
      expect(createRequest.headers["x-trace-id"]).toMatch(/^[0-9a-f-]{36}$/u);
      expect(createRequest.headers["idempotency-key"]).toMatch(/^project\.create:[0-9a-f-]{36}$/u);

      await act(async () => {
        await state.completeProjectCreate();
        await Promise.resolve();
      });
      const exactWorkspacePath = `/projects/${PROJECT_ID}/inspiration`;
      await waitFor(() => {
        expect(navigation.push).toHaveBeenCalledExactlyOnceWith(exactWorkspacePath);
        expect(navigation.state.pathname).toBe(exactWorkspacePath);
        expect(screen.getByRole("heading", { name: PROJECT_TITLE })).toBeVisible();
      });
      expect(screen.getByLabelText("Inspiration mount slot")).toBeVisible();
      expect(
        screen.getByText("灵感构思", { selector: "strong[data-project-status='INSPIRATION']" })
      ).toBeVisible();
      expect(screen.getByRole("navigation", { name: "创作模块" })).toBeVisible();
      expect(screen.queryByText(/Settings|KNOWLEDGE_GRAPH|IMPORT_ANALYSIS|Stylist/u)).not.toBeInTheDocument();
      expect(state.projectCreateRequests).toHaveLength(1);
      expect(state.projectDetailRequests).toHaveLength(1);
      expect(state.projectDetailRequests[0]).toMatchObject({ method: "GET", body: "" });
      expect(state.projectDetailRequests[0]?.headers.cookie).toContain("nm.session=session-fixture");
      expect(state.projectDetailRequests[0]?.headers["x-trace-id"]).toMatch(/^[0-9a-f-]{36}$/u);
      expect(state.projectDetailRequests[0]?.headers["x-csrf-token"]).toBeUndefined();
      expect(state.projectDetailRequests[0]?.headers["idempotency-key"]).toBeUndefined();
      expect(state.projectListRequests).toBeGreaterThanOrEqual(2);
      const listRequestsBeforeFreshRemount = state.projectListRequests;

      view.unmount();
      view = undefined;
      firstOwner.getSnapshot().client.clear();
      await disposeDefaultAuthEpochCoordinator();
      navigation.push.mockClear();
      navigation.replace.mockClear();
      setNavigationLocation("/projects");

      const freshOwner = createSessionQueryClientOwner(() => createAppQueryClient("browser"));
      owners.push(freshOwner);
      view = render(createElement(ProjectIntegrationApp, { owner: freshOwner }));
      const projectList = await screen.findByRole("list", { name: "项目列表" });
      await waitFor(() => {
        expect(within(projectList).getAllByRole("listitem")).toHaveLength(1);
      });
      expect(state.projectListRequests).toBeGreaterThan(listRequestsBeforeFreshRemount);
      expect(within(projectList).getByRole("link", { name: `进入项目：${PROJECT_TITLE}` })).toHaveAttribute(
        "href",
        exactWorkspacePath
      );
      expect(within(projectList).getByText("更新于 2026.09.02")).toHaveAttribute(
        "dateTime",
        PROJECT_UPDATED_AT
      );
      expect(screen.queryByLabelText(/成本|模型|风格|状态筛选/iu)).not.toBeInTheDocument();
      expect(screen.queryByText(/删除项目|恢复项目|Settings/iu)).not.toBeInTheDocument();
      expect(relativeRequests.length).toBeGreaterThan(0);
      expect(relativeRequests.every((path) => path.startsWith("/api/"))).toBe(true);
    } catch (error: unknown) {
      primaryFailure = { reason: error };
    }

    const cleanupFailures: unknown[] = [];
    try {
      view?.unmount();
      view = undefined;
    } catch (error: unknown) {
      cleanupFailures.push(error);
    }
    try {
      await settleWithin(state.completeProjectCreate(), 1_000);
      await Promise.resolve();
    } catch (error: unknown) {
      cleanupFailures.push(error);
    }
    for (const timer of state.timers) clearTimeout(timer);
    state.timers.clear();
    try {
      await cleanupIntegrationResources(owners, view);
    } catch (error: unknown) {
      cleanupFailures.push(error);
    }
    try {
      restoreFetch?.();
    } catch (error: unknown) {
      cleanupFailures.push(error);
    }
    try {
      restoreLocks?.();
    } catch (error: unknown) {
      cleanupFailures.push(error);
    }
    try {
      await cleanupNetworkResources(next, upstream, "Projects Hub integration 网络资源清理失败");
    } catch (error: unknown) {
      cleanupFailures.push(error);
    }
    throwCollectedFailures(primaryFailure, cleanupFailures, "Projects Hub integration 验证或资源清理失败");
  }, 60_000);
});
