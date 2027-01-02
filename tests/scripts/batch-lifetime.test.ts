/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：核验批次停止合流、桌面断开传播、未核实保留和普通子进程回收。
 */
import { spawn } from "node:child_process";
import { once } from "node:events";
import { Socket } from "node:net";
import { connect, createServer, TLSSocket } from "node:tls";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { expect, it, vi } from "vitest";
import { closeOnAbort, watchWorker } from "../../scripts/cross-machine/batch-lifetime.ts";
import { requireStopped } from "../../scripts/cross-machine/batch-policy.ts";
import { link, peer, pin, tlsPolicy } from "../../scripts/cross-machine/live-link.ts";
import { serverIdentity } from "../../scripts/cross-machine/server-identity.ts";
import { exerciseStages, runEditor } from "../../scripts/cross-machine/workbench-stages.ts";
import { free } from "../../scripts/cross-machine/workbench-service.ts";

const run = "12".repeat(12);
it.skipIf(process.platform !== "linux").each(["取消先到", "断开先到"])(
  "一次停机只转发一次，独立进程组退出且保留现场 %s",
  async (mode) => {
    const worker = fileURLToPath(new URL("./batch-worker-fixture.ts", import.meta.url));
    const child = spawn(process.execPath, ["--experimental-strip-types", worker, "--fixture"], {
      env: { NODE_ENV: "test" },
      stdio: "pipe",
      timeout: 15000,
      killSignal: "SIGKILL"
    });
    child.stderr.resume();
    const forward = vi.spyOn(child, "kill");
    const reader = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    const socket = new Socket();
    const scope = new AbortController();
    const life = watchWorker(child, socket, scope.signal);
    try {
      const line = await reader.next();
      expect(line.done).toBe(false);
      const ports = String(line.value).split(" ").map(Number);
      expect(new Set(ports).size).toBe(2);
      if (mode === "取消先到") {
        scope.abort();
        socket.destroy();
      } else {
        const closed = once(socket, "close");
        socket.destroy();
        await closed;
        scope.abort();
      }
      expect(life.signal.aborted).toBe(true);
      expect((await reader.next()).value).toBe("draining");
      // 模拟同一终端进程组收到的第二次信号，不能在清理期间恢复默认退出。
      if (child.pid) process.kill(child.pid, "SIGTERM");
      expect((await reader.next()).value).toBe("held");
      expect(await life.closed).toBe(1);
      expect(child.signalCode).toBeNull();
      await life.close();
      expect(forward.mock.calls).toEqual([["SIGTERM"]]);
      for (const port of ports) await free(port);
    } finally {
      socket.destroy();
      await life.close();
      forward.mockRestore();
    }
  },
  20000
);

it.each(["桌面离线", "批次终止"])("中止两端的在途读帧，不能作为停止证明 %s", async (mode) => {
  const a = new TLSSocket(new Socket()),
    b = new TLSSocket(new Socket());
  const scope = new AbortController();
  const left = link(a, run, "a", scope),
    right = link(b, run, "b", scope);
  try {
    const results = Promise.allSettled([left.ack("done"), right.ack("preview")]);
    b.push("{");
    if (mode === "桌面离线") a.destroy();
    else scope.abort();
    expect((await results).map((x) => x.status)).toEqual(["rejected", "rejected"]);
    expect(scope.signal.aborted && a.destroyed && b.destroyed).toBe(true);
    expect(() => {
      requireStopped({ a: left, b: right });
    }).toThrow();
    expect(() => {
      right.send("held");
    }).toThrow();
  } finally {
    a.destroy();
    b.destroy();
  }
});

it("已停止桌面正常离开不打断另一端，只有两份确认可回收", async () => {
  const scope = new AbortController();
  const sockets = [new TLSSocket(new Socket()), new TLSSocket(new Socket())] as const;
  const a = link(sockets[0], run, "a", scope),
    b = link(sockets[1], run, "b", scope);
  try {
    for (const [actor, current, socket] of [
      ["a", a, sockets[0]],
      ["b", b, sockets[1]]
    ] as const) {
      expect(() => {
        requireStopped({ a, b });
      }).toThrow();
      socket.push(JSON.stringify({ run, actor, n: 1, phase: "stopped", body: true }) + "\n");
      await current.ack("stopped");
      const closed = once(socket, "close");
      socket.destroy();
      await closed;
      expect(scope.signal.aborted).toBe(false);
    }
    requireStopped({ a, b });
  } finally {
    for (const socket of sockets) socket.destroy();
  }
});

it("取消后已缓冲的下一帧也不能继续创作", async () => {
  const socket = new TLSSocket(new Socket());
  const scope = new AbortController();
  const wire = link(socket, run, "b", scope);
  try {
    socket.push(
      ["ready", "creative"]
        .map((phase, i) => JSON.stringify({ run, actor: "b", n: i + 1, phase, body: true }) + "\n")
        .join("")
    );
    await wire.ack("ready");
    scope.abort();
    await expect(wire.ack("creative")).rejects.toThrow();
  } finally {
    socket.destroy();
  }
});

it("停止后不得从撤权核验进入创作", async () => {
  const scope = new AbortController();
  const creative = vi.fn(() => Promise.resolve());
  await expect(
    exerciseStages(
      true,
      {
        bindings: () => Promise.resolve(),
        read: async (_actor, next) => {
          await next?.();
        },
        verifyRevocation: () => Promise.resolve(),
        verifySamples: () => {
          scope.abort();
          return Promise.resolve();
        },
        productionDone: vi.fn(),
        creative
      },
      scope.signal
    )
  ).rejects.toThrow();
  expect(creative).not.toHaveBeenCalled();
});

it.each(["start", "pause", "close", "resume"])(
  "撤销创作不得拉起下一进程，已启动服务仍要关闭 %s",
  async (mode) => {
    const scope = new AbortController();
    let launched = 0,
      closed = 0;
    const visit = (step: string) => {
      if (step === mode) scope.abort();
    };
    const restore = vi.fn(() => Promise.resolve());
    await expect(
      runEditor(
        {
          start: () => {
            visit("start");
            launched++;
            return Promise.resolve(
              Object.assign(
                () => {
                  visit("close");
                  closed++;
                  return Promise.resolve();
                },
                { stopWriter: () => Promise.resolve() }
              )
            );
          },
          bindings: () => Promise.resolve(),
          pause: () => {
            visit("pause");
            return Promise.resolve(1);
          },
          resume: () => {
            visit("resume");
            return Promise.resolve();
          },
          restoreProduction: restore
        },
        scope.signal
      )
    ).rejects.toThrow();
    expect(launched).toBe(mode === "resume" ? 2 : 1);
    expect(closed).toBe(launched);
    expect(restore).not.toHaveBeenCalled();
  }
);

it("浏览器退出一次，清理异常不能被取消吞掉", async () => {
  const scope = new AbortController();
  const dispose = vi.fn(() => Promise.reject(Error("close failed")));
  const close = closeOnAbort(scope.signal, dispose);
  scope.abort();
  expect(dispose).toHaveBeenCalledTimes(1);
  await expect(close()).rejects.toThrow("close failed");
  expect(dispose).toHaveBeenCalledTimes(1);
});

it.skipIf(process.platform !== "linux").each(["正常确认", "未确认断开"])(
  "真实双向 TLS 桌面收尾 %s",
  async (mode) => {
    const host = "127.0.0.1";
    const issue = (name: string) => serverIdentity(name.repeat(24), host, String(Date.now()));
    const writer = issue("0"),
      a = issue("1"),
      b = issue("2");
    const service = createServer({ ...tlsPolicy, ...writer, ca: [a.cert, b.cert], requestCert: true });
    const sockets = new Set<TLSSocket>();
    const control = new AbortController();
    service.listen(0, host);
    try {
      await once(service, "listening");
      const address = service.address();
      if (!address || typeof address === "string") throw Error("没有临时监听");
      const port = address.port;
      async function open(actor: "a" | "b", identity: typeof a) {
        const accepted = once(service, "secureConnection", { signal: AbortSignal.timeout(3000) });
        const socket = connect({ host, port, ...tlsPolicy, ...identity, ca: writer.cert });
        sockets.add(socket);
        const [connection] = await Promise.all([accepted, once(socket, "secureConnect")]);
        const incoming: unknown = connection[0];
        if (!(incoming instanceof TLSSocket)) throw Error("没有桌面");
        sockets.add(incoming);
        expect(peer(socket, host) === pin(writer.cert) && peer(incoming, host) === pin(identity.cert)).toBe(
          true
        );
        const desktop = link(socket, run, actor);
        const origin = link(incoming, run, actor, control);
        desktop.send("ready");
        await origin.ack("ready");
        return { desktop, origin, socket, incoming };
      }
      const first = await open("a", a),
        second = await open("b", b);
      const waiting = Promise.allSettled([second.origin.ack("preview", 3000)]);
      if (mode === "未确认断开") {
        first.socket.destroy();
        expect((await waiting)[0].status).toBe("rejected");
        expect(control.signal.aborted).toBe(true);
        expect(() => {
          requireStopped({ a: first.origin, b: second.origin });
        }).toThrow();
        return;
      }
      const stop = async (item: typeof first) => {
        const closed = once(item.incoming, "close", { signal: AbortSignal.timeout(3000) });
        item.origin.send("stop");
        await item.desktop.ack("stop");
        item.desktop.send("stopped");
        item.desktop.close();
        await item.origin.ack("stopped", 3000);
        item.origin.close();
        await closed;
        expect(control.signal.aborted).toBe(false);
      };
      await stop(first);
      second.desktop.send("preview");
      expect((await waiting)[0].status).toBe("fulfilled");
      await stop(second);
      requireStopped({ a: first.origin, b: second.origin });
    } finally {
      for (const socket of sockets) socket.destroy();
      if (service.listening)
        await new Promise<void>((resolve) =>
          service.close(() => {
            resolve();
          })
        );
    }
  },
  12000
);
