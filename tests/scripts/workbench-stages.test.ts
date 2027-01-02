/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证两段工作台的授权前置、停接与恢复顺序、断链保护及最终状态。
 */

import { EventEmitter } from "node:events";
import { Socket } from "node:net";
import { PassThrough } from "node:stream";
import { TLSSocket } from "node:tls";
import { expect, it, vi } from "vitest";
import { link } from "../../scripts/cross-machine/live-link.ts";
import { loginBudget } from "../../scripts/cross-machine/login-budget.ts";
import {
  apiPhase,
  exerciseStages,
  productionWeb,
  runEditor
} from "../../scripts/cross-machine/workbench-stages.ts";
import { checkChapter } from "../../scripts/cross-machine/workbench-evidence.ts";
import { closeServices, verifyExit } from "../../scripts/cross-machine/workbench-service.ts";
import { originFailure, watchInstallation, watchOrigin } from "../../scripts/cross-machine/origin-result.ts";
import { activationDelay } from "../../scripts/cross-machine/lab.ts";

it("双桌面已安装后时钟跳出证书有效期，只核身取消未配对安装一次", () => {
  for (const time of [-5001, 3600000]) {
    const lease = watchInstallation();
    const calls: string[] = [];
    const desktop = lease.bind((op) => {
      calls.push(op);
      return op === "cancel-install" ? ["UNPAIRED CLEAN"] : ["waiting", "waiting"];
    });
    desktop("start");
    expect(desktop("status")).toEqual(["waiting", "waiting"]);
    expect(() => activationDelay(0, 3600000, time)).toThrow();
    expect(lease.cancel()).toBe("UNPAIRED CLEAN");
    expect(lease.cancel()).toBeUndefined();
    expect(calls).toEqual(["start", "status", "cancel-install"]);
  }
});

it("安装回执丢失也要核身取消，桌面拒绝或清理未确认均保留现场", () => {
  for (const failed of [false, true]) {
    const lease = watchInstallation();
    const calls: string[] = [];
    const desktop = lease.bind((op) => {
      calls.push(op);
      if (op === "start" || failed) throw Error("no reply");
      return ["incomplete"];
    });
    expect(lease.cancel()).toBeUndefined();
    expect(() => desktop("start")).toThrow("no reply");
    expect(lease.cancel()).toBe("UNPAIRED HOLD");
    expect(lease.cancel()).toBeUndefined();
    expect(calls).toEqual(["start", "cancel-install"]);
  }
});

it("开始交付或正常回收即使丢失回执也不得再按未配对清理", () => {
  for (const op of ["deliver", "collect"]) {
    const lease = watchInstallation();
    const calls: string[] = [];
    const desktop = lease.bind((action) => {
      calls.push(action);
      if (op === action) throw Error("no reply");
      return [];
    });
    desktop("start");
    expect(() => desktop(op)).toThrow("no reply");
    expect(lease.cancel()).toMatch(/^HOLD/u);
    expect(calls).toEqual(["start", op]);
  }
});

it("清理完成后业务失败不误报桌面保留", () => {
  const lease = watchInstallation();
  const desktop = lease.bind(() => []);
  for (const op of ["start", "deliver", "collect"]) desktop(op);
  lease.collected();
  expect(lease.cancel()).toBeUndefined();
});

it("控制连接丢失退出事件时有界收尾，迟到的零退出码不能证明写作机回收", async () => {
  vi.useFakeTimers();
  try {
    for (const mode of ["closed", "failed", "hung", "late"]) {
      const proc = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(),
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        kill: vi.fn(() => true),
        unref: vi.fn()
      });
      const origin = watchOrigin(proc);
      const done = origin.finish();
      if (mode === "failed") proc.emit("error", Error("interrupted"));
      if (mode === "closed" || mode === "failed") {
        proc.emit("close", 0);
        expect(await done).toBe(mode === "failed" ? null : 0);
        expect(proc.kill).not.toHaveBeenCalled();
        for (const pipe of [proc.stdin, proc.stdout, proc.stderr]) pipe.destroy();
      } else {
        await vi.advanceTimersByTimeAsync(35 * 60_000);
        expect(proc.kill).toHaveBeenCalledTimes(1);
        if (mode === "late") proc.emit("close", 0);
        await vi.advanceTimersByTimeAsync(5000);
        expect(await done).toBeUndefined();
        expect(proc.unref).toHaveBeenCalledTimes(mode === "hung" ? 1 : 0);
        for (const pipe of [proc.stdin, proc.stdout, proc.stderr]) expect(pipe.destroyed).toBe(true);
      }
      expect(vi.getTimerCount()).toBe(0);
    }
  } finally {
    vi.useRealTimers();
  }
});

it("主动关停只接受 Next 的 143 和 API 的 0，信号中止和强退不能签收", () => {
  for (const api of [false, true]) {
    const normal = { exitCode: api ? 0 : 143, signalCode: null };
    verifyExit(normal, api, "requested");
    expect(() => {
      verifyExit(normal, !api, "requested");
    }).toThrow();
    for (const state of ["running", "forced"] as const)
      expect(() => {
        verifyExit(normal, api, state);
      }).toThrow();
    for (const exitCode of [1, 130, null])
      expect(() => {
        verifyExit({ exitCode, signalCode: null }, api, "requested");
      }).toThrow();
    for (const signalCode of ["SIGTERM", "SIGKILL"] as const)
      expect(() => {
        verifyExit({ exitCode: null, signalCode }, api, "requested");
      }).toThrow();
  }
});

it("移除后的服务关停失败归属原服务，API 失败也要回收 Web", async () => {
  for (const fault of ["none", "api-stop", "web-stop"]) {
    const calls: string[] = [];
    const close = (name: string) => () => {
      calls.push(name);
      return name === fault ? Promise.reject(Error(name)) : Promise.resolve();
    };
    const result = closeServices(close("api-stop"), close("web-stop"), (step) =>
      calls.push(step + "-failed")
    );
    if (fault === "none") await expect(result).resolves.toBeUndefined();
    else await expect(result).rejects.toThrow(fault);
    expect(calls).toEqual([
      "api-stop",
      ...(fault === "api-stop" ? ["api-stop-failed"] : []),
      "web-stop",
      ...(fault === "web-stop" ? ["web-stop-failed"] : [])
    ]);
  }
});

it("已交付证书后报告写作机实际失败阶段，不回显其他输出", () => {
  const step = "deliver-server-cert";
  const raw = 'ignored\r\n{"scope":"e03","failed":"origin"}\r\n';
  expect(originFailure(raw, true, step)).toStrictEqual({
    step: "164-origin",
    phase: "origin",
    reason: undefined
  });
  expect(originFailure(raw, false, step).step).toBe(step);
  expect(
    originFailure('{"scope":"e03","failed":"history-save","reason":"ENOSPC"}', true, step)
  ).toStrictEqual({ step: "164-history-save", phase: "history-save", reason: "ENOSPC" });
  for (const text of ["", "ignored", '{"scope":"e03","failed":"origin","reason":"not a code"}'])
    expect(originFailure(text, true, step)).toStrictEqual({
      step: "164-result",
      phase: undefined,
      reason: undefined
    });
});

it("每位作者在跨网关连续登录时独立计时，失败也扣减且不重试", async () => {
  let elapsed = 0;
  const waits: number[] = [];
  const clock = () => elapsed;
  const sleep = (ms: number) => {
    waits.push(ms);
    elapsed += ms;
    return Promise.resolve();
  };
  const a = loginBudget(clock, sleep);
  const b = loginBudget(clock, sleep);
  let sent = 0;
  const enter = () => {
    sent++;
    return Promise.resolve();
  };
  await expect(
    a(() => {
      sent++;
      return Promise.reject(Error("结果未知"));
    })
  ).rejects.toThrow("结果未知");
  for (let k = 0; k < 4; k++) await a(enter);
  await b(enter);
  expect(waits).toEqual([]);
  expect(sent).toBe(6);
  elapsed += 3456;
  await a(enter);
  await a(enter);
  expect(waits).toEqual([8544, 12000]);
  expect(sent).toBe(8);
  elapsed += 120000;
  for (let k = 0; k < 6; k++) await a(enter);
  expect(waits).toEqual([8544, 12000, 12000]);
});

it("登录期间不积累未确认额度，同一作者不得并发发起", async () => {
  let elapsed = 0;
  const waits: number[] = [];
  const login = loginBudget(
    () => elapsed,
    (ms) => {
      waits.push(ms);
      elapsed += ms;
      return Promise.resolve();
    }
  );
  const ok = () => Promise.resolve();
  for (let k = 0; k < 4; k++) await login(ok);
  await login(async () => {
    elapsed += 24000;
    await expect(login(ok)).rejects.toThrow();
  });
  await login(ok);
  expect(waits).toEqual([12000]);
});
it("原站保持生产，测试阶段只能使用本机协作与模拟渠道", () => {
  expect(apiPhase("production", true)).toStrictEqual({
    NODE_ENV: "production",
    LLM_PROVIDER: "mock",
    AUTH_DEV_CREDENTIALS_ENABLED: "false",
    SELF_HOSTED_ORIGIN: "http://localhost:13480",
    SELF_HOSTED_PAIRING_ENABLED: "true"
  });
  expect(productionWeb(true).NODE_ENV).toBe("production");
  expect(() => apiPhase("creative", false)).toThrow();
  expect(apiPhase("creative", true)).toStrictEqual({
    NODE_ENV: "test",
    LLM_PROVIDER: "mock",
    AUTH_DEV_CREDENTIALS_ENABLED: "false",
    LOCAL_CLI_ENABLED: "true"
  });
});

function recorder(fault: string) {
  const calls: string[] = [];
  const mark = (name: string) => {
    calls.push(name);
    return name === fault ? Promise.reject(Error(name)) : Promise.resolve();
  };
  return { calls, mark };
}

function record(fault = "") {
  const { calls, mark } = recorder(fault);
  const stages: Parameters<typeof exerciseStages>[1] = {
    bindings: () => mark("bindings"),
    read: async (actor, ack) => {
      await mark("read-" + actor);
      if (ack && fault !== "skip-" + actor) {
        await ack();
        if (fault === "duplicate-" + actor) await ack();
      }
    },
    verifyRevocation: (actor) => mark("verify-" + actor),
    verifySamples: () => mark("samples"),
    productionDone: () => {
      calls.push("record");
    },
    creative: () => mark("creative")
  };
  return { calls, stages };
}
it("双作者均撤权并复核样书才切换，纯只读轮次不切换", async () => {
  const control = record();
  await exerciseStages(false, control.stages);
  expect(control.calls).toEqual(["bindings", "read-a", "read-b", "bindings"]);
  const batch = record();
  await exerciseStages(true, batch.stages);
  expect(batch.calls).toEqual([
    "bindings",
    "read-a",
    "verify-a",
    "read-b",
    "verify-b",
    "verify-a",
    "bindings",
    "samples",
    "record",
    "creative",
    "bindings"
  ]);
});

it.each([
  "bindings",
  "read-a",
  "skip-a",
  "duplicate-a",
  "verify-a",
  "read-b",
  "skip-b",
  "verify-b",
  "samples"
])("生产核验失败禁止创作 %s", async (fault) => {
  const { calls, stages } = record(fault);
  await expect(exerciseStages(true, stages)).rejects.toThrow();
  expect(calls).not.toContain("record");
  expect(calls).not.toContain("creative");
});

function round(fault = "") {
  const { calls, mark } = recorder(fault);
  let count = 0;
  const done = runEditor({
    start: async () => {
      const id = String(++count);
      await mark("start" + id);
      return Object.assign(() => mark("close" + id), { stopWriter: () => mark("stop" + id) });
    },
    bindings: () => mark("verify" + String(count)),
    pause: async (stop) => {
      await mark("preview");
      await stop();
      await mark("unlock");
      return "original";
    },
    resume: (target) => {
      expect(target).toBe("original");
      return mark("resume");
    },
    restoreProduction: () => mark("production")
  });
  return { calls, done };
}

it("暂停时先停接再释放锁，正常退出后才重启并重新核验", async () => {
  const { calls, done } = round();
  await expect(done).resolves.toBe("original");
  expect(calls).toEqual([
    "start1",
    "verify1",
    "preview",
    "stop1",
    "unlock",
    "close1",
    "start2",
    "verify2",
    "resume",
    "close2",
    "production"
  ]);
});

it.each([
  "start1",
  "verify1",
  "preview",
  "stop1",
  "close1",
  "start2",
  "verify2",
  "resume",
  "close2",
  "production"
])("阶段故障不能签收，恢复生产前收回已启动进程 %s", async (fault) => {
  const { calls, done } = round(fault);
  await expect(done).rejects.toThrow(fault);
  expect(calls.at(-1)).toBe("production");
  for (const i of ["1", "2"]) {
    const active = calls.includes("start" + i) && fault !== "start" + i;
    expect(calls.filter((c) => c === "close" + i)).toHaveLength(Number(active));
  }
  if (!["resume", "close2", "production"].includes(fault)) expect(calls).not.toContain("resume");
});

it("恢复时计数符合也须为已通过且生成结束，暂停时不得留在流式", () => {
  const restored = {
    attempts: 0,
    submissions: 0,
    versions: 3,
    published: true,
    generated: 1,
    decisions: 1,
    status: "APPROVED",
    draft_substate: "done"
  };
  checkChapter(restored, true);
  for (const bad of [
    { status: "USER_REVIEW" },
    { status: "DRAFTING" },
    { draft_substate: "paused" },
    { generated: 2 },
    { versions: 2 },
    { decisions: 2 },
    { attempts: 1 },
    { submissions: 1 }
  ])
    expect(() => {
      checkChapter({ ...restored, ...bad }, true);
    }).toThrow();
  const paused = {
    attempts: 0,
    submissions: 0,
    versions: 0,
    published: false,
    generated: 0,
    decisions: 0,
    status: "DRAFTING",
    draft_substate: "paused",
    draft_revision: 3
  };
  checkChapter(paused, false);
  for (const bad of [
    { draft_substate: "streaming" },
    { status: "BACKLOG" },
    { draft_revision: 4 },
    { published: true },
    { generated: 1 }
  ])
    expect(() => {
      checkChapter({ ...paused, ...bad }, false);
    }).toThrow();
});

it.each(["半帧", "断链"] as const)(
  "锁内等待整帧受限，销毁连接且不能吞掉后续帧 %s",
  async (mode) => {
    const socket = new TLSSocket(new Socket());
    try {
      const wire = link(socket, "ab".repeat(12), "b");
      const pending = wire.ack("preview", 80);
      if (mode === "半帧") socket.push("{");
      else socket.destroy();
      await expect(pending).rejects.toThrow();
      expect(socket.destroyed).toBe(true);
      expect(() => {
        wire.send("held");
      }).toThrow();
    } finally {
      socket.destroy();
    }
  },
  2000
);
