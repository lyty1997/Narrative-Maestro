/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：对照两个独立工作台的 Worker 请求，数据库终态相同也不能放过缺失、换号或断流的查回。
 */
import { EventEmitter } from "node:events";
import type { Page } from "playwright-core";
import { it, expect, vi } from "vitest";
import { z } from "zod";
import { observeWriter, writerRound, verifyReplay } from "../../scripts/cross-machine/writer-observation.ts";
import { replayLoading, type ReplayRequest } from "../../scripts/cross-machine/writer-loading.ts";

const uuid = (n: number) => "01945678-1234-7abc-8123-" + String(n).padStart(12, "0");
const project = uuid(101);
const chapter = uuid(102);
const origin = "http://nm-" + "1".repeat(32) + ".localhost:45123";
const address = (id = chapter, book = project) =>
  new URL(origin + "/projects#/projects/" + book + "/chapters/" + id);
const target = origin + "/api/v1/chapters/" + chapter + "/generate";
const operation = (n: number) => "chapter.generate:" + uuid(n);
type Round = ReturnType<typeof writerRound>;
function send(
  round: Round,
  id: string,
  n: number,
  url = target,
  headers: Record<string, string> = { "Idempotency-Key": operation(n) }
) {
  round.record({
    method: "Network.requestWillBeSent",
    params: { requestId: id, timestamp: 1, request: { method: "POST", url, headers } }
  });
}
function response(
  round: Round,
  id: string,
  status = 200,
  mimeType = status === 423 ? "application/json" : "text/event-stream",
  fromDiskCache = false
) {
  round.record({
    method: "Network.responseReceived",
    params: { requestId: id, timestamp: 2, response: { status, url: target, mimeType, fromDiskCache } }
  });
}
function end(round: Round, id: string, ok = true) {
  round.record({
    method: ok ? "Network.loadingFinished" : "Network.loadingFailed",
    params: { requestId: id }
  });
}
function paused() {
  const first = writerRound(address(), project);
  send(first, "1", 1);
  response(first, "1", 423);
  end(first, "1");
  send(first, "2", 2);
  response(first, "2");
  end(first, "2", false);
  return first.finish();
}
function resumed() {
  const next = writerRound(address(), project, paused());
  // 另起浏览器后 CDP 请求编号可以重新计数。
  send(next, "1", 3);
  response(next, "1");
  next.closing();
  end(next, "1", false);
  return next;
}
it("争锁、暂停、重新生成和成功查回须为同章四请求三个操作", async () => {
  const ready = resumed();
  send(ready, "x", 7, origin + "/api/v1/chapters/" + chapter, {});
  send(ready, "2", 3, target, { "idempotency-key": operation(3) });
  response(ready, "2");
  const body = stream(completed, done);
  ready.record({
    method: "Network.dataReceived",
    params: { requestId: "2", dataLength: Buffer.byteLength(body) }
  });
  end(ready, "2");
  expect(() => ready.finish()).toThrow();
  await ready.replay(({ id }) => {
    expect(id).toBe("2");
    return Promise.resolve({ body, base64Encoded: false });
  });
  const { keys } = ready.finish();
  expect(keys[0]).toBe(keys[1]);
  expect(keys).toHaveLength(2);
  expect(keys).not.toContain(operation(3));
});

const common = {
  occurred_at: "2026-06-21T00:00:00.000Z",
  task_id: uuid(42),
  request_id: uuid(43),
  trace_id: uuid(44)
};
const completed = { ...common, sequence: 1, type: "progress", payload: { stage: "completed" } };
const done = {
  ...common,
  sequence: 2,
  type: "done",
  payload: { chapter_id: chapter, completion_status: "succeeded", usage_event_ids: [uuid(46)] }
};
const stream = (...parts: unknown[]) =>
  parts.map((part) => "data: " + JSON.stringify(part) + "\n\n").join("");
it("原号短回放只接受同一请求同任务的 completed 与成功 done", async () => {
  const body = stream(completed, done);
  await verifyReplay({ body, base64Encoded: false }, chapter);
  await verifyReplay({ body: Buffer.from(body).toString("base64"), base64Encoded: true }, chapter);
  await expect(
    verifyReplay({ body: Buffer.from(body).toString("base64") + "@", base64Encoded: true }, chapter)
  ).rejects.toThrow();
});
it.each([
  ["流内失败", stream(completed, { ...done, payload: { ...done.payload, completion_status: "failed" } })],
  ["流内取消", stream(completed, { ...done, payload: { ...done.payload, completion_status: "cancelled" } })],
  ["空响应", ""],
  ["截断", stream(completed)],
  ["乱序", stream(done, completed)],
  ["隔次回复", stream(completed, { ...done, request_id: uuid(47) })],
  ["异章回复", stream(completed, { ...done, payload: { ...done.payload, chapter_id: uuid(48) } })],
  [
    "用量大小写重复",
    stream(completed, {
      ...done,
      payload: { ...done.payload, usage_event_ids: [uuid(46), uuid(46).toUpperCase()] }
    })
  ],
  [
    "重复用量",
    stream(completed, { ...done, payload: { ...done.payload, usage_event_ids: [uuid(46), uuid(46)] } })
  ],
  ["重复结束", stream(completed, done, done)]
])("收到 200 并结束仍拒绝伪查回 %s", async (_, body) => {
  await expect(verifyReplay({ body, base64Encoded: false }, chapter)).rejects.toThrow();
});

it.each([
  ["只有三次", (r: Round) => r.finish()],
  [
    "换号",
    (r: Round) => {
      send(r, "2", 4);
    }
  ],
  [
    "复用暂停号",
    (r: Round) => {
      send(r, "2", 2);
    }
  ],
  [
    "错章",
    (r: Round) => {
      send(r, "2", 3, target.replace(chapter, uuid(500)));
    }
  ],
  [
    "错来源",
    (r: Round) => {
      send(r, "2", 3, target.replace("45123", "45124"));
    }
  ],
  [
    "无操作号",
    (r: Round) => {
      send(r, "2", 3, target, {});
    }
  ],
  [
    "重复头",
    (r: Round) => {
      send(r, "2", 3, target, { "idempotency-key": operation(3), "Idempotency-Key": operation(3) });
    }
  ],
  [
    "同一网络请求",
    (r: Round) => {
      send(r, "1", 3);
    }
  ],
  [
    "第五次",
    (r: Round) => {
      send(r, "2", 3);
      send(r, "3", 3);
    }
  ]
] as const)("计数相同也拒绝错误查回 %s", (_, bad) => {
  const ready = resumed();
  expect(() => bad(ready)).toThrow("隔离测试断言未满足");
});
it.each(["未响应", "只有握手", "流失败", "缓存", "错误状态", "错误类型", "不同请求"])(
  "查回必须完整交付 %s",
  (mode) => {
    const ready = resumed();
    send(ready, "2", 3);
    expect(() => {
      if (mode === "未响应") return ready.finish();
      response(
        ready,
        mode === "不同请求" ? "3" : "2",
        mode === "错误状态" ? 409 : 200,
        mode === "错误类型" ? "application/json" : undefined,
        mode === "缓存"
      );
      if (mode !== "只有握手") end(ready, "2", mode !== "流失败");
      return ready.finish();
    }).toThrow("隔离测试断言未满足");
  }
);
it("不同书、不同章、首次两请求同号和关闭前偷跑查回均无效", () => {
  const first = writerRound(address(), project);
  send(first, "1", 1);
  expect(() => {
    send(first, "2", 1);
  }).toThrow();
  const prior = paused();
  expect(() => writerRound(address(chapter, uuid(501)), uuid(501), prior)).toThrow();
  expect(() => writerRound(address(uuid(501)), project, prior)).toThrow();
  const early = writerRound(address(), project, prior);
  send(early, "1", 3);
  response(early, "1");
  expect(() => {
    send(early, "2", 3);
  }).toThrow();
  end(early, "1");
  expect(() => {
    early.closing();
  }).toThrow();
});

const fourth: ReplayRequest = { id: "41.8", route: target, sent: 1, headers: 2, abortedAt: 3 };
const source = "ThrottlingURLLoader::Start";
const load = "CorsURLLoader::CorsURLLoader";
const reply = "network::URLLoader::SendResponseToClient";
const finish = "CorsURLLoader::HandleComplete";
function point(name: string, ts: number, args: Record<string, unknown>, pid = 55) {
  return { name, ts, args, pid, tid: 77, ph: "X", cat: "loading" };
}
function link(ph: string, ts: number, id = "0x1") {
  return { ...point(reply, ts, {}), ph, id };
}
const originStart = point(source, 1100000, { request_id: 700 }, 41);
const opened = point(load, 1200000, { request_id: 700, url: target });
const sent = point(reply, 1700000, { url: target });
const outgoing = link("s", sent.ts);
const incoming = link("f", 2400000);
const closed = point(finish, incoming.ts, { error_code: 0 });
const evidence = [originStart, opened, sent, outgoing, incoming, closed];
const unrelated = [
  point(source, 1111111, { request_id: 701 }, 41),
  point(load, 1222222, { request_id: 701, url: target + "x" }),
  point(reply, 1800000, { url: target + "x" }),
  link("s", 1800000, "0x2"),
  link("f", 2399999, "0x2"),
  point(finish, 2399999, { error_code: 0 })
];
function checkLoad(events: readonly unknown[], request = fourth) {
  const proof = replayLoading(request);
  for (const item of events) proof.record(item);
  proof.finish(false);
}

it("加载分批倒序交付时按 Worker 与 flow 核实第四次请求，不取最近的网络结果", () => {
  checkLoad([...unrelated, ...evidence].reverse());
  for (const missing of evidence)
    expect(() => {
      checkLoad([...unrelated, ...evidence.filter((e) => e !== missing)]);
    }).toThrow();
  // 无论相邻请求先结束还是后结束，都不得把它的成功算在本次断流上。
  for (const ts of [2399999, 2400001]) {
    const wrong = point(finish, ts, { error_code: 0 });
    const bad = point(finish, incoming.ts, { error_code: -355 });
    expect(() => {
      checkLoad([wrong, ...evidence.slice(0, -1), bad]);
    }).toThrow();
    expect(() => {
      checkLoad([bad, ...evidence.slice(0, -1), wrong]);
    }).toThrow();
  }
});

it("同章旧请求、进程或流不符、取消后才完成均无效", () => {
  for (const request of [
    { id: "40.8" },
    { id: "invalid" },
    { route: target + "?alt" },
    { sent: 1.2 },
    { headers: 1.5 },
    { abortedAt: 2.3 }
  ])
    expect(() => {
      checkLoad(evidence, { ...fourth, ...request });
    }).toThrow();
  const changes = [
    { ...opened, args: { request_id: 701, url: target } },
    { ...outgoing, id: "0x9" },
    { ...incoming, tid: 1 },
    { ...closed, pid: 41 },
    { ...closed, args: {} },
    { ...incoming, ts: closed.ts + 1 }
  ];
  for (const candidate of changes)
    expect(() => {
      checkLoad(evidence.map((e) => (e.name === candidate.name && e.ph === candidate.ph ? candidate : e)));
    }).toThrow();
});
it("同一微秒多条加载或完成、多个流指向同一结束点均拒绝", () => {
  for (const extra of [...evidence, link("f", incoming.ts, "0x3"), { ...sent, args: { url: "other" } }])
    expect(() => {
      checkLoad([...evidence, extra]);
    }).toThrow();
});

// 只合成浏览器事件。由正式 observeWriter 绑定会话、发 CDP 命令、读回第四次响应和解除监听。
function sandbox(mode: string) {
  const commands: string[] = [];
  const stages: string[] = [];
  const cdp = new EventEmitter();
  const sessionId = "worker";
  const body = stream(completed, done);
  const signal = (message: unknown) => {
    cdp.emit("Target.receivedMessageFromTarget", { sessionId, message: JSON.stringify(message) });
  };
  const params = z.object({ id: z.int(), method: z.string(), params: z.record(z.string(), z.unknown()) });
  const sendCommand = (method: string, args?: Record<string, unknown>) => {
    commands.push(method);
    if (method === "Target.getTargets")
      return { targetInfos: [{ type: "shared_worker", url: origin + "/maestro-worker.js", targetId: "1" }] };
    if (method === "Target.attachToTarget") return { sessionId };
    if (method === "Tracing.end") {
      const error = { 无分块结束符: -355, 连接重置: -101, 提前取消: -2, 结束事件矛盾: -355 }[mode];
      const terminal = point(finish, closed.ts, { error_code: error ?? 0 });
      for (const value of [[...unrelated, terminal, incoming], evidence.slice(0, 4).reverse()])
        cdp.emit("Tracing.dataCollected", { value });
      if (mode !== "缺失收尾") cdp.emit("Tracing.tracingComplete", { dataLossOccurred: mode === "跟踪丢失" });
    }
    if (method !== "Target.sendMessageToTarget") return {};
    const message = params.parse(JSON.parse(String(args?.["message"])));
    commands.push(message.method);
    if (
      mode === "迟到重试" &&
      message.method === "Network.configureDurableMessages" &&
      !("maxTotalBufferSize" in message.params)
    )
      handshake("41.9");
    if (message.method === "Network.getResponseBody") {
      expect(message.params).toEqual({ requestId: fourth.id });
      const contents = mode === "重复帧" ? body + body : mode === "截断帧" ? body.slice(0, -2) : body;
      if (mode === "无响应体") signal({ id: message.id, error: {} });
      else signal({ id: message.id, result: { body: contents, base64Encoded: false } });
      if (mode === "重复答复") signal({ id: message.id, result: { body, base64Encoded: false } });
    } else signal({ id: message.id, result: {} });
    return {};
  };
  const driver = Object.assign(cdp, {
    send: (name: string, args?: Record<string, unknown>) => Promise.resolve(sendCommand(name, args)),
    detach: () => {
      commands.push("detach");
      return Promise.resolve();
    }
  });
  const page = {
    url: () => address().href,
    context: () => ({
      pages: () => [page],
      browser: () => ({ contexts: () => [1], newBrowserCDPSession: () => Promise.resolve(driver) })
    })
  };
  function emit(method: string, requestId: string, data: Record<string, unknown> = {}) {
    signal({ method: "Network." + method, params: { requestId, ...data } });
  }
  function handshake(id: string) {
    emit("requestWillBeSent", id, {
      timestamp: 1,
      request: {
        method: "POST",
        url: target,
        headers: { "idempotency-key": operation(3) }
      }
    });
    emit("responseReceived", id, {
      timestamp: 2,
      response: { status: 200, url: target, mimeType: "text/event-stream" }
    });
  }
  async function run() {
    return observeWriter(
      page as unknown as Page,
      project,
      paused(),
      (closing) => {
        handshake("41.7");
        closing();
        emit("loadingFailed", "41.7");
        if (mode === "页面失败") throw Error("页面失败");
        handshake(fourth.id);
        emit("dataReceived", fourth.id, { dataLength: 11 });
        emit("dataReceived", fourth.id, {
          dataLength: Buffer.byteLength(body) - (mode === "缺字节" ? 12 : 11)
        });
        if (mode === "迟到" || mode === "结束事件矛盾")
          setTimeout(() => {
            emit("loadingFinished", fourth.id);
          }, 70);
        else if (mode !== "无终态")
          emit("loadingFailed", fourth.id, {
            timestamp: 3,
            type: "Fetch",
            canceled: mode !== "非取消",
            errorText: mode === "网络错误" ? "net::ERR_CONNECTION_RESET" : "net::ERR_ABORTED",
            ...(mode === "策略阻断" ? { blockedReason: "other" } : {})
          });
        if (mode === "同号重试") handshake("41.9");
        return Promise.resolve();
      },
      (stage) => {
        stages.push(stage);
      }
    );
  }
  return { commands, stages, run, cdp };
}

function expectReleased(fixture: ReturnType<typeof sandbox>) {
  expect(fixture.commands.filter((x) => x === "Tracing.end")).toHaveLength(1);
  expect(fixture.commands.slice(-2)).toEqual(["Target.detachFromTarget", "detach"]);
  expect(fixture.cdp.listenerCount("Target.receivedMessageFromTarget")).toBe(0);
  expect(fixture.cdp.listenerCount("Tracing.dataCollected")).toBe(0);
  expect(fixture.cdp.listenerCount("Tracing.tracingComplete")).toBe(0);
}

it.each(["迟到", "渲染进程取消"])("页面先就绪后实收同号短回放 %s", async (mode) => {
  const fixture = sandbox(mode);
  const { keys } = await fixture.run();
  expect(keys).toHaveLength(2);
  expect(keys[0]).toBe(keys[1]);
  expect(fixture.commands.filter((x) => x === "Network.getResponseBody")).toHaveLength(1);
  expectReleased(fixture);
  expect(fixture.stages.at(-1)).toBe("writer-replay-close");
});

it.each([
  ["无分块结束符", "loading"],
  ["连接重置", "loading"],
  ["提前取消", "loading"],
  ["结束事件矛盾", "loading"],
  ["跟踪丢失", "loading"],
  ["缺失收尾", "loading"],
  ["网络错误", "request"],
  ["策略阻断", "request"],
  ["非取消", "request"],
  ["缺字节", "bytes"],
  ["重复帧", "stream"],
  ["截断帧", "stream"],
  ["无响应体", "body"],
  ["重复答复", "body"],
  ["同号重试", "request"],
  ["迟到重试", "close"],
  ["页面失败", "armed"],
  ["无终态", "pending"]
])("拒绝不完整的同号查回并收回观测 %s", async (mode, stage) => {
  vi.useFakeTimers();
  try {
    const fixture = sandbox(mode);
    const result = expect(fixture.run()).rejects.toThrow();
    await vi.runAllTimersAsync();
    await result;
    expectReleased(fixture);
    expect(fixture.stages.at(-1)).toBe("writer-replay-" + stage);
    if (!["bytes", "stream", "body", "close"].includes(stage))
      expect(fixture.commands).not.toContain("Network.getResponseBody");
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});
