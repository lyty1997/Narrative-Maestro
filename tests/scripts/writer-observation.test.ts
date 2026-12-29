/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：对照两个独立工作台的 Worker 请求，数据库终态相同也不能放过缺失、换号或断流的查回。
 */
import { it, expect } from "vitest";
import { writerRound, verifyReplay } from "../../scripts/cross-machine/writer-observation.ts";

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
    params: { requestId: id, request: { method: "POST", url, headers } }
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
    params: { requestId: id, response: { status, url: target, mimeType, fromDiskCache } }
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
it("争锁、暂停、重新生成和成功查回须为同章四请求三个操作", () => {
  const ready = resumed();
  send(ready, "x", 7, origin + "/api/v1/chapters/" + chapter, {});
  send(ready, "2", 3, target, { "idempotency-key": operation(3) });
  response(ready, "2");
  end(ready, "2");
  expect(ready.replay()).toBe("2");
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
});
it.each([
  ["流内失败", stream(completed, { ...done, payload: { ...done.payload, completion_status: "failed" } })],
  ["流内取消", stream(completed, { ...done, payload: { ...done.payload, completion_status: "cancelled" } })],
  ["空响应", ""],
  ["截断", stream(completed)],
  ["乱序", stream(done, completed)],
  ["隔次回复", stream(completed, { ...done, request_id: uuid(47) })],
  ["异章回复", stream(completed, { ...done, payload: { ...done.payload, chapter_id: uuid(48) } })],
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
