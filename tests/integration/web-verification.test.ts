/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：卡住工作台只读核验，区分取消交付、原查询真正结束和授权变化。
 */
import { EventEmitter, getEventListeners, once } from "node:events";
import { setImmediate as turn } from "node:timers/promises";
import { expect, it, vi } from "vitest";
import { CLI_REQUEST_MS, WEB_ME, WEB_STREAMS, createUuidV7 } from "@narrative-maestro/shared";
import { openWebChannel, type WebChannel, type WebRoute } from "../../apps/api/src/cli/web-channel.ts";

const input = { operation_id: createUuidV7(), origin_id: "1".repeat(32), local_port: 41000 };
const owner = {
  instance: "local",
  device: "one",
  fingerprint: "first",
  account: "author",
  tenant: "space",
  generation: "one"
};

function deliver(c: WebChannel, signal: AbortSignal, output: string[]) {
  return c.deliver(
    c.reply.channel_id,
    "GET",
    WEB_ME,
    signal,
    () => {
      output.push("body");
      return Promise.resolve();
    },
    {
      trace: createUuidV7(),
      respond() {
        output.push("headers");
      }
    },
    {
      wait: () => Promise.resolve(),
      complete() {
        output.push("trailer");
      }
    }
  );
}

it.each(["建连", "换号", "读取前"])("设备核验卡在%s时断开不依赖查询完成，迟到拒绝已收回", async (where) => {
  const gate = new EventEmitter();
  const connection = new AbortController();
  let stall = where === "建连",
    settled = false;
  const check = async (signal: AbortSignal) => {
    if (!stall) return owner;
    const resume = once(gate, "release");
    gate.emit("checking", signal);
    await resume;
    settled = true;
    throw Error("迟到拒绝");
  };
  const route: WebRoute = {
    method: "GET",
    path: WEB_ME,
    stream: false,
    async *read() {
      yield await Promise.resolve(Buffer.from("{}"));
    }
  };
  const observed = once(gate, "checking", { signal: AbortSignal.timeout(2000) });
  const opened = openWebChannel(input, connection.signal, check, [route]);
  const c = stall ? undefined : await opened;
  stall = true;
  const output: string[] = [];
  const task = c
    ? where === "换号"
      ? c.accepts(owner.account, owner.tenant)
      : deliver(c, connection.signal, output)
    : opened;
  const outcome = task.then(
    () => "allowed",
    () => "cancelled"
  );
  try {
    const [signal] = (await observed) as [AbortSignal];
    connection.abort();
    await turn();
    expect(signal.aborted).toBe(true);
    expect(getEventListeners(signal, "abort")).toHaveLength(0);
    expect(await Promise.race([outcome, Promise.resolve("pending")])).toBe("cancelled");
    expect([settled, output]).toEqual([false, []]);
  } finally {
    gate.emit("release");
    await outcome;
    await turn();
    c?.close();
  }
  expect([settled, output]).toEqual([true, []]);
});

it.each(["注销", "断流", "超时"])(
  "原登录通过后设备核验未返回，%s阻止首块且迟到结果不影响新请求",
  async (change) => {
    const life = new AbortController();
    const client = new AbortController();
    const gate = new EventEmitter();
    let stall = false,
      requests = 0,
      finished = 0;
    const route: WebRoute = {
      path: WEB_ME,
      method: "GET",
      stream: false,
      async *read(_s, ex) {
        if (++requests === 1)
          ex?.protect?.(life.signal, () => {
            stall = true;
            return Promise.resolve();
          });
        ex?.respond(200, { "content-type": "application/json" });
        yield await Promise.resolve(Buffer.from("{}"));
      }
    };
    const c = await openWebChannel(
      input,
      new AbortController().signal,
      async () => {
        if (!stall) return owner;
        const resume = once(gate, "release");
        await resume;
        finished++;
        return undefined;
      },
      [route]
    );
    const output: string[] = [];
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const result = deliver(c, client.signal, output).then(
        () => "allowed",
        () => "cancelled"
      );
      try {
        await turn();
        expect(gate.listenerCount("release")).toBe(1);
        if (change === "注销") life.abort();
        else if (change === "断流") client.abort();
        else await vi.advanceTimersByTimeAsync(CLI_REQUEST_MS);
        await turn();
        expect(await Promise.race([result, Promise.resolve("pending")])).toBe("cancelled");
        expect([output, finished, vi.getTimerCount()]).toEqual([[], 0, 0]);
        stall = false;
        await deliver(c, new AbortController().signal, output);
      } finally {
        gate.emit("release");
        await result;
        await turn();
      }
      expect([finished, c.signal.aborted, requests, output]).toEqual([
        1,
        false,
        2,
        ["headers", "body", "trailer"]
      ]);
    } finally {
      c.close();
      vi.useRealTimers();
    }
  }
);

it("连续取消释放流但不无限堆积登录查询，迟到失败后恢复容量", async () => {
  const gate = new EventEmitter();
  let stall = true,
    started = 0,
    finished = 0;
  const lifetime = new AbortController();
  const route: WebRoute = {
    path: WEB_ME,
    method: "GET",
    stream: false,
    async *read(_s, ex) {
      ex?.protect?.(lifetime.signal, async () => {
        if (!stall) return;
        started++;
        await once(gate, "release");
        finished++;
        throw Error("迟到失败");
      });
      ex?.respond(200, { "content-type": "application/json" });
      yield await Promise.resolve(Buffer.from("{}"));
    }
  };
  const c = await openWebChannel(input, new AbortController().signal, () => Promise.resolve(owner), [route]);
  const output: string[] = [];
  const waits: Promise<boolean>[] = [];
  try {
    try {
      for (let i = 0; i < WEB_STREAMS * 3; i++) {
        const abort = new AbortController();
        const task = deliver(c, abort.signal, output).then(
          () => true,
          () => false
        );
        waits.push(task);
        await turn();
        abort.abort();
        await turn();
        expect(await Promise.race([task, Promise.resolve("pending")])).toBe(false);
      }
      expect([started, finished, output, gate.listenerCount("release")]).toEqual([
        WEB_STREAMS,
        0,
        [],
        WEB_STREAMS
      ]);
    } finally {
      stall = false;
      gate.emit("release");
      await Promise.all(waits);
      await turn();
    }
    expect([started, finished, c.signal.aborted]).toEqual([WEB_STREAMS, WEB_STREAMS, false]);
    await deliver(c, new AbortController().signal, output);
    expect(output).toEqual(["headers", "body", "trailer"]);
  } finally {
    c.close();
  }
});
