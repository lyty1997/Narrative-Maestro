/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在隔离 Edge 的共享 Worker 内旁听生成请求，不改写流量，仅在内存对照操作摘要和网络完成状态。
 */
import { createHash } from "node:crypto";
import type { Page } from "playwright-core";
import { z } from "zod";
import { parseSse } from "../../apps/web/src/api/sse.ts";
import {
  findWriterTerminalUsageViolation,
  WriterSseChunkSchema,
  WRITER_SSE_FRAMING_LIMITS
} from "../../packages/shared/src/api/llm-stream.ts";
import { guard } from "./lab.ts";
import { bounded, startLoading, type ReplayRequest } from "./writer-loading.ts";

interface Previous {
  chapter: string;
  project: string;
  keys: string[];
}
interface Attempt {
  id: string;
  key: string;
  status?: number;
  end?: string;
  sent: number;
  headers?: number;
  bytes: number;
  abortedAt?: number;
}
type Mark = (stage: string) => void;
const event = z.object({
  method: z.string(),
  params: z.object({
    requestId: z.string().min(1),
    timestamp: z.number().optional(),
    dataLength: z.int().nonnegative().optional(),
    type: z.string().optional(),
    errorText: z.string().optional(),
    canceled: z.boolean().optional(),
    blockedReason: z.unknown().optional(),
    corsErrorStatus: z.unknown().optional(),
    request: z.unknown().optional(),
    response: z.unknown().optional()
  })
});
const tracked = new Set([
  "Network.requestWillBeSent",
  "Network.responseReceived",
  "Network.dataReceived",
  "Network.loadingFinished",
  "Network.loadingFailed"
]);
const request = z.object({ url: z.string(), method: z.string(), headers: z.record(z.string(), z.unknown()) });
const response = z.object({
  url: z.string(),
  status: z.number(),
  mimeType: z.string(),
  fromDiskCache: z.boolean().optional(),
  fromPrefetchCache: z.boolean().optional(),
  fromServiceWorker: z.boolean().optional()
});

// 只保留合成操作号的摘要，不记录 URL、请求头、响应体或 CDP 原帧。
export function writerRound(page: URL, project: string, previous?: Previous) {
  const chapter = page.hash.split("/").at(-1);
  guard(
    z.uuidv7().safeParse(chapter).success &&
      chapter &&
      page.hash === "#/projects/" + project + "/chapters/" + chapter
  );
  if (previous)
    guard(previous.project === project && previous.chapter === chapter && previous.keys.length === 2);
  const route = page.origin + "/api/v1/chapters/" + chapter + "/generate";
  const attempts: Attempt[] = [];
  let closing = false;
  let verified = false;
  function record(frame: unknown) {
    if (
      !frame ||
      typeof frame !== "object" ||
      !("method" in frame) ||
      typeof frame.method !== "string" ||
      !tracked.has(frame.method)
    )
      return;
    const parsed = event.safeParse(frame);
    guard(parsed.success);
    const { method, params } = parsed.data;
    const id = params.requestId;
    const attempt = attempts.find((a) => a.id === id);
    if (method === "Network.requestWillBeSent") {
      const req = request.safeParse(params.request);
      guard(req.success && !attempt);
      const { url, headers } = req.data;
      if (!new URL(url).pathname.endsWith("/generate")) return;
      guard(url === route && req.data.method === "POST" && attempts.length < 2);
      const names = Object.keys(headers).filter((k) => k.toLowerCase() === "idempotency-key");
      const key = names[0] && headers[names[0]];
      guard(
        names.length === 1 &&
          typeof key === "string" &&
          key.startsWith("chapter.generate:") &&
          z.uuidv7().safeParse(key.slice("chapter.generate:".length)).success
      );
      const digest = createHash("sha256").update(key).digest("hex");
      if (previous) {
        guard(!previous.keys.includes(digest));
        if (attempts.length) guard(closing && digest === attempts[0]?.key);
      } else guard(digest !== attempts[0]?.key);
      attempts.push({ id, key: digest, sent: params.timestamp ?? 0, bytes: 0 });
    } else if (attempt && method === "Network.responseReceived") {
      const res = response.safeParse(params.response);
      guard(
        res.success &&
          res.data.url === route &&
          !res.data.fromDiskCache &&
          !res.data.fromPrefetchCache &&
          !res.data.fromServiceWorker
      );
      const expected = previous || attempt !== attempts[0] ? 200 : 423;
      guard(!attempt.status && !attempt.end && res.data.status === expected);
      guard(res.data.mimeType === (expected === 423 ? "application/json" : "text/event-stream"));
      attempt.status = res.data.status;
      attempt.headers = params.timestamp ?? 0;
    } else if (attempt && previous && attempt === attempts[1] && method === "Network.dataReceived") {
      guard(attempt.status === 200 && !attempt.end && params.dataLength !== undefined);
      attempt.bytes += params.dataLength;
      guard(attempt.bytes <= 65536);
    } else if (attempt && (method === "Network.loadingFinished" || method === "Network.loadingFailed")) {
      guard(attempt.status && !attempt.end);
      attempt.end = method;
      if (previous && attempt === attempts[1] && method === "Network.loadingFailed") {
        // 转交 ReadableStream 可能让渲染进程报告取消。它只能进入独立复核，
        // 不能证明网络正常结束。显式断流、策略阻断或缺失原因直接拒绝。
        guard(
          params.type === "Fetch" &&
            params.canceled === true &&
            params.errorText === "net::ERR_ABORTED" &&
            params.timestamp !== undefined &&
            params.blockedReason === undefined &&
            params.corsErrorStatus === undefined
        );
        attempt.abortedAt = params.timestamp;
      }
    }
  }
  return {
    record,
    closing: () => {
      guard(previous && !closing && attempts.length === 1 && attempts[0]?.status === 200 && !attempts[0].end);
      closing = true;
    },
    ended: () => !!attempts[1]?.end,
    async replay(receive: (request: ReplayRequest) => Promise<unknown>, report?: Mark) {
      const last = attempts[1];
      guard(
        previous &&
          closing &&
          !verified &&
          last?.status === 200 &&
          last.headers &&
          (last.end === "Network.loadingFinished" || last.abortedAt !== undefined)
      );
      const value = await receive({
        id: last.id,
        route,
        sent: last.sent,
        headers: last.headers,
        ...(last.abortedAt === undefined ? {} : { abortedAt: last.abortedAt })
      });
      report?.("writer-replay-stream");
      const size = await verifyReplay(value, chapter);
      report?.("writer-replay-bytes");
      guard(size === last.bytes);
      verified = true;
    },
    finish() {
      guard(attempts.length === 2 && attempts.every((a) => a.status));
      guard(previous ? closing && verified : attempts[0]?.end === "Network.loadingFinished");
      return { chapter, project, keys: attempts.map((a) => a.key) };
    }
  };
}

export async function verifyReplay(value: unknown, chapter: string) {
  const body = z.object({ body: z.string().max(65536), base64Encoded: z.boolean() }).safeParse(value);
  guard(body.success);
  const bytes = Buffer.from(body.data.body, body.data.base64Encoded ? "base64" : "utf8");
  guard(
    bytes.length <= 65536 && bytes.toString(body.data.base64Encoded ? "base64" : "utf8") === body.data.body
  );
  const stream = new Response(bytes).body;
  guard(stream);
  const events = [];
  for await (const chunk of parseSse(stream, WriterSseChunkSchema, { limits: WRITER_SSE_FRAMING_LIMITS })) {
    guard(events.length < 2);
    events.push(chunk);
  }
  const [first, last] = events;
  guard(
    first?.type === "progress" &&
      first.sequence === 1 &&
      first.payload.stage === "completed" &&
      last?.type === "done" &&
      last.sequence === 2 &&
      last.payload.chapter_id === chapter &&
      last.payload.completion_status === "succeeded" &&
      findWriterTerminalUsageViolation({
        terminal: last.payload,
        observedUsage: [],
        deliveryMode: "terminal_replay"
      }) === null &&
      first.request_id === last.request_id &&
      first.task_id === last.task_id &&
      first.trace_id === last.trace_id
  );
  return bytes.length;
}

// Playwright 的页面和上下文网络事件均不覆盖 SharedWorker。仅附着这个新浏览器
// 已登录的唯一工作台 Worker，禁用协议调试输出，不注入脚本，不接管或重发请求。
export async function observeWriter(
  page: Page,
  project: string,
  previous: Previous | undefined,
  act: (closing: () => void) => Promise<void>,
  report?: Mark
) {
  const location = new URL(page.url());
  const browser = page.context().browser();
  guard(browser && !process.env["DEBUG"] && !process.env["PWDEBUG"]);
  guard(
    /^http:\/\/nm-[a-f0-9]{32}\.localhost:\d+$/u.test(location.origin) &&
      browser.contexts().length === 1 &&
      page
        .context()
        .pages()
        .every((p) => new URL(p.url()).origin === location.origin)
  );
  const evidence = writerRound(location, project, previous);
  if (previous) report?.("writer-replay-browser");
  const cdp = await browser.newBrowserCDPSession();
  let stopLoading: Awaited<ReturnType<typeof startLoading>> | undefined;
  let unsubscribe: (() => void) | undefined;
  let attached: string | undefined;
  try {
    if (previous) report?.("writer-replay-targets");
    const { targetInfos } = await bounded(cdp.send("Target.getTargets"), performance.now() + 3000);
    const workers = targetInfos.filter((t) => t.type === "shared_worker");
    const worker = workers[0];
    if (previous) report?.("writer-replay-worker");
    guard(worker && workers.length === 1 && worker.url === location.origin + "/maestro-worker.js");
    if (previous) report?.("writer-replay-attach");
    const { sessionId } = await bounded(
      cdp.send("Target.attachToTarget", {
        targetId: worker.targetId,
        flatten: false
      }),
      performance.now() + 3000
    );
    attached = sessionId;
    let failed = false;
    const valid = () => !failed;
    let seq = 0;
    let onAnswer: ((result: unknown) => void) | undefined;
    let onTerminal: (() => void) | undefined;
    const terminal = new Promise<void>((resolve) => {
      onTerminal = resolve;
    });
    function listen({ sessionId: from, message }: { sessionId: string; message: string }) {
      if (failed || from !== sessionId) return;
      try {
        const frame: unknown = JSON.parse(message);
        if (frame && typeof frame === "object" && "id" in frame) {
          guard(
            onAnswer &&
              frame.id === seq &&
              "result" in frame &&
              frame.result !== undefined &&
              !("error" in frame)
          );
          onAnswer(frame.result);
          onAnswer = undefined;
        } else {
          evidence.record(frame);
          if (evidence.ended()) onTerminal?.();
        }
      } catch {
        failed = true;
        onTerminal?.();
        onAnswer?.(undefined);
      }
    }
    cdp.on("Target.receivedMessageFromTarget", listen);
    unsubscribe = () => {
      cdp.off("Target.receivedMessageFromTarget", listen);
    };
    async function command(
      method: string,
      params: Record<string, unknown> = {},
      end = performance.now() + 3000
    ) {
      guard(valid() && !onAnswer && performance.now() < end);
      // 命令的内层答复可能早于外层 send 返回；必须先登记，且只接收本命令的一次答复。
      const pending = new Promise<unknown>((resolve) => {
        onAnswer = resolve;
      });
      const message = JSON.stringify({ id: ++seq, method, params });
      await bounded(cdp.send("Target.sendMessageToTarget", { sessionId, message }), end);
      const answer = await bounded(pending, end);
      guard(valid() && answer !== undefined);
      return answer;
    }
    if (previous) report?.("writer-replay-listen");
    await command("Network.enable", { maxPostDataSize: 0 });
    if (previous) {
      report?.("writer-replay-cache");
      await command("Network.configureDurableMessages", {
        maxTotalBufferSize: 524288,
        maxResourceBufferSize: 65536
      });
      report?.("writer-replay-trace");
      stopLoading = await startLoading(cdp);
      report?.("writer-replay-armed");
    }
    await act(evidence.closing);
    if (stopLoading) {
      // UI 和 Worker 的事件通道独立。等迟到的终态与读回、验流共用原有 3 秒预算。
      const end = performance.now() + 3000;
      const collect = stopLoading;
      report?.("writer-replay-pending");
      await bounded(terminal, end);
      report?.("writer-replay-request");
      guard(valid() && evidence.ended() && page.url() === location.href);
      await evidence.replay(async (request) => {
        report?.("writer-replay-loading");
        await collect(request, end);
        report?.("writer-replay-body");
        return command("Network.getResponseBody", { requestId: request.id }, end);
      }, report);
      guard(valid() && performance.now() < end);
      report?.("writer-replay-close");
      await command("Network.configureDurableMessages");
    }
    await command("Network.disable");
    guard(valid());
    return evidence.finish();
  } finally {
    unsubscribe?.();
    try {
      await stopLoading?.();
    } finally {
      try {
        if (attached)
          await bounded(
            cdp.send("Target.detachFromTarget", { sessionId: attached }),
            performance.now() + 3000
          );
      } finally {
        await cdp.detach();
      }
    }
  }
}
