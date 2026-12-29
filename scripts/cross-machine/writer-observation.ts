/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在隔离 Edge 的共享 Worker 内旁听生成请求，不改写流量，仅在内存对照操作摘要和网络完成状态。
 */
import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { Page } from "playwright-core";
import { z } from "zod";
import { parseSse } from "../../apps/web/src/api/sse.ts";
import { WriterSseChunkSchema, WRITER_SSE_FRAMING_LIMITS } from "../../packages/shared/src/api/llm-stream.ts";
import { guard } from "./lab.ts";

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
}
const event = z.object({
  method: z.string(),
  params: z.object({
    requestId: z.string().min(1),
    request: z.unknown().optional(),
    response: z.unknown().optional()
  })
});
const request = z.object({ url: z.string(), method: z.string(), headers: z.record(z.string(), z.unknown()) });
const response = z.object({
  url: z.string(),
  status: z.number(),
  mimeType: z.string(),
  fromDiskCache: z.boolean().optional(),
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
  function record(frame: unknown) {
    const parsed = event.safeParse(frame);
    if (!parsed.success) return;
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
      attempts.push({ id, key: digest });
    } else if (attempt && method === "Network.responseReceived") {
      const res = response.safeParse(params.response);
      guard(res.success && res.data.url === route && !res.data.fromDiskCache && !res.data.fromServiceWorker);
      const expected = previous || attempt !== attempts[0] ? 200 : 423;
      guard(!attempt.status && !attempt.end && res.data.status === expected);
      guard(res.data.mimeType === (expected === 423 ? "application/json" : "text/event-stream"));
      attempt.status = res.data.status;
    } else if (attempt && (method === "Network.loadingFinished" || method === "Network.loadingFailed")) {
      guard(attempt.status && !attempt.end);
      attempt.end = method;
    }
  }
  return {
    record,
    closing: () => {
      guard(previous && !closing && attempts.length === 1 && attempts[0]?.status === 200 && !attempts[0].end);
      closing = true;
    },
    replay() {
      const last = attempts[1];
      guard(previous && closing && last?.status === 200 && last.end === "Network.loadingFinished");
      return last.id;
    },
    finish() {
      guard(attempts.length === 2 && attempts.every((a) => a.status));
      guard(
        previous
          ? closing && attempts[1]?.end === "Network.loadingFinished"
          : attempts[0]?.end === "Network.loadingFinished"
      );
      return { chapter, project, keys: attempts.map((a) => a.key) };
    }
  };
}

export async function verifyReplay(value: unknown, chapter: string) {
  const body = z.object({ body: z.string().max(65536), base64Encoded: z.boolean() }).safeParse(value);
  guard(body.success);
  const stream = new Response(Buffer.from(body.data.body, body.data.base64Encoded ? "base64" : "utf8")).body;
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
      first.request_id === last.request_id &&
      first.task_id === last.task_id &&
      first.trace_id === last.trace_id
  );
}

// Playwright 的页面和上下文网络事件均不覆盖 SharedWorker。仅附着这个新浏览器
// 已登录的唯一工作台 Worker，禁用协议调试输出，不注入脚本，不接管或重发请求。
export async function observeWriter(
  page: Page,
  project: string,
  previous: Previous | undefined,
  act: (closing: () => void) => Promise<void>
) {
  const location = new URL(page.url());
  const browser = page.context().browser();
  guard(browser && !process.env["DEBUG"] && !process.env["PWDEBUG"]);
  const evidence = writerRound(location, project, previous);
  const cdp = await browser.newBrowserCDPSession();
  try {
    const { targetInfos } = await cdp.send("Target.getTargets");
    const workers = targetInfos.filter(
      (t) => t.type === "shared_worker" && t.url === location.origin + "/maestro-worker.js"
    );
    const worker = workers[0];
    guard(worker && workers.length === 1);
    const { sessionId } = await cdp.send("Target.attachToTarget", {
      targetId: worker.targetId,
      flatten: false
    });
    let failed = false;
    let seq = 0;
    let answer: unknown;
    cdp.on("Target.receivedMessageFromTarget", ({ sessionId: from, message }) => {
      if (failed || from !== sessionId) return;
      try {
        const frame: unknown = JSON.parse(message);
        if (frame && typeof frame === "object" && "id" in frame) {
          guard(frame.id === seq && "result" in frame && frame.result !== undefined && !("error" in frame));
          answer = frame.result;
        } else evidence.record(frame);
      } catch {
        failed = true;
      }
    });
    async function command(method: string, params: Record<string, unknown> = {}) {
      answer = undefined;
      const message = JSON.stringify({ id: ++seq, method, params });
      const end = performance.now() + 3000;
      await cdp.send("Target.sendMessageToTarget", { sessionId, message });
      while (!failed && answer === undefined && performance.now() < end) await delay(10);
      guard(!failed && answer !== undefined);
      return answer as unknown;
    }
    await command("Network.enable", { maxPostDataSize: 0 });
    await act(evidence.closing);
    // 只读取已核实同号的第四条短回放。HTTP 200 也可能返回流内失败，不能据此签收。
    if (previous) {
      const requestId = evidence.replay();
      await verifyReplay(await command("Network.getResponseBody", { requestId }), previous.chapter);
    }
    await command("Network.disable");
    await cdp.send("Target.detachFromTarget", { sessionId });
    return evidence.finish();
  } finally {
    await cdp.detach();
  }
}
