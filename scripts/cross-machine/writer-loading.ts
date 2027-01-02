/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：只在独立验收浏览器中用加载事件核实第四次生成请求的网络结束码。
 */
import type { CDPSession } from "playwright-core";
import { z } from "zod";
import { guard } from "./lab.ts";

export interface ReplayRequest {
  readonly id: string;
  readonly route: string;
  readonly sent: number;
  readonly headers: number;
  readonly abortedAt?: number;
}

const start = "ThrottlingURLLoader::Start";
const open = "CorsURLLoader::CorsURLLoader";
const send = "network::URLLoader::SendResponseToClient";
const complete = "CorsURLLoader::HandleComplete";
const kind = z.object({
  cat: z.literal("loading"),
  name: z.enum([start, open, send, complete]),
  ph: z.enum(["X", "s", "f"])
});
const point = z.object({ pid: z.int(), tid: z.int(), ts: z.int().nonnegative() });
type Point = z.infer<typeof point>;
const details = z.object({
  id: z.union([z.int(), z.string().min(1).max(64)]).optional(),
  args: z
    .object({
      request_id: z.int().optional(),
      url: z.string().optional(),
      error_code: z.int().optional()
    })
    .optional()
});
function only<T>(items: readonly T[], match: (item: T) => boolean): T {
  const found = items.filter(match);
  guard(found.length === 1 && found[0] !== undefined);
  return found[0];
}

// CDP Network 的编号和网络服务的 request_id 是两个命名空间。先用 Worker 的
// 进程和握手区间绑定唯一加载器，再沿同一响应的 flow 连到完成事件，不能取最近一次成功。
export function replayLoading(request: ReplayRequest) {
  const worker = /^([1-9]\d*)\.\d+$/u.exec(request.id);
  guard(
    worker &&
      request.sent > 0 &&
      request.headers >= request.sent &&
      (request.abortedAt === undefined || request.abortedAt >= request.headers)
  );
  const pid = Number(worker[1]);
  // 两类 CDP 事件共用本机单调时钟，秒换微秒，不按两台机器的时间估算。
  const from = Math.round(request.sent * 1e6);
  const until = Math.round(request.headers * 1e6);
  guard(Number.isSafeInteger(pid) && Number.isSafeInteger(from) && Number.isSafeInteger(until));
  const starts: (Point & { requestId: number })[] = [];
  const loads: (Point & { requestId: number })[] = [];
  const sends: (Point & { target: boolean })[] = [];
  const links: (Point & { id: string | number; phase: "s" | "f" })[] = [];
  const ends: (Point & { code: number })[] = [];
  let count = 0;
  function record(raw: unknown) {
    const tag = kind.safeParse(raw);
    if (!tag.success) return;
    const { name, ph } = tag.data;
    if (ph !== "X" && name !== send) return;
    const p = point.safeParse(raw);
    guard(p.success);
    const { ts } = p.data;
    if (ts < from || (ts > until && name !== complete && ph !== "f")) return;
    guard(++count <= 4096);
    const parsed = details.safeParse(raw);
    guard(parsed.success);
    const { args, id } = parsed.data;
    if (ph !== "X") {
      guard(id !== undefined);
      links.push({ ...p.data, phase: ph, id });
    } else if (name === start && p.data.pid === pid) {
      guard(args?.request_id !== undefined);
      starts.push({ ...p.data, requestId: args.request_id });
    } else if (name === open && args?.url === request.route) {
      guard(args.request_id !== undefined);
      loads.push({ ...p.data, requestId: args.request_id });
    } else if (name === send) {
      sends.push({ ...p.data, target: args?.url === request.route });
    } else if (name === complete) {
      guard(args?.error_code !== undefined);
      ends.push({ ...p.data, code: args.error_code });
    }
  }
  function finish(lost: boolean) {
    guard(!lost);
    const load = only(loads, () => true);
    const source = only(starts, (x) => x.requestId === load.requestId);
    const response = only(sends, (x) => x.target);
    const thread = (p: Point) => p.pid === load.pid && p.tid === load.tid;
    guard(thread(response) && source.ts <= load.ts && load.ts <= response.ts);
    // 同一线程同一微秒存在多个候选时也不能凭事件数组的交付顺序选取。
    only(sends, (x) => thread(x) && x.ts === response.ts);
    const first = only(links, (x) => x.phase === "s" && thread(x) && x.ts === response.ts);
    only(links, (x) => x.phase === "s" && thread(x) && x.id === first.id);
    const last = only(links, (x) => x.phase === "f" && thread(x) && x.id === first.id);
    only(links, (x) => x.phase === "f" && thread(x) && x.ts === last.ts);
    const end = only(ends, (x) => thread(x) && x.ts === last.ts);
    guard(end.ts >= response.ts && end.code === 0);
    if (request.abortedAt !== undefined) guard(end.ts <= Math.round(request.abortedAt * 1e6));
  }
  return { record, finish };
}

export async function bounded<T>(operation: Promise<T>, deadline: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      operation,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => {
            reject(Error("浏览器取证超时"));
          },
          Math.max(0, deadline - performance.now())
        );
      })
    ]);
    guard(performance.now() < deadline);
    return result;
  } finally {
    clearTimeout(timer);
  }
}

// 独立浏览器只开 loading，不启用含请求头的 timeline 或网络日志。CDP 在 end 后
// 分批交付，逐项筛选并丢弃原帧。即使操作失败也要停止采集和解除监听。
export async function startLoading(cdp: CDPSession) {
  await bounded(
    cdp.send("Tracing.start", {
      transferMode: "ReportEvents",
      traceConfig: {
        recordMode: "recordUntilFull",
        traceBufferSizeInKb: 2048,
        includedCategories: ["loading"],
        excludedCategories: ["*"]
      }
    }),
    performance.now() + 3000
  );
  let stopped = false;
  return async (request?: ReplayRequest, deadline = performance.now() + 3000) => {
    if (stopped) return;
    const proof = request && replayLoading(request);
    stopped = true;
    let invalid = false;
    let done: ((lost: boolean) => void) | undefined;
    const pending = new Promise<boolean>((resolve) => {
      done = resolve;
    });
    function receive({ value }: { value: unknown[] }) {
      if (!proof || invalid) return;
      try {
        for (const row of value) proof.record(row);
      } catch {
        invalid = true;
      }
    }
    function finish({ dataLossOccurred }: { dataLossOccurred: unknown }) {
      done?.(dataLossOccurred !== false);
    }
    cdp.on("Tracing.dataCollected", receive);
    cdp.on("Tracing.tracingComplete", finish);
    try {
      await bounded(cdp.send("Tracing.end"), deadline);
      const lost = await bounded(pending, deadline);
      guard(!invalid);
      proof?.finish(lost);
    } finally {
      cdp.off("Tracing.dataCollected", receive);
      cdp.off("Tracing.tracingComplete", finish);
    }
  };
}
