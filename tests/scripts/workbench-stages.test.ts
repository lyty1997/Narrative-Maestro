/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证两段工作台的授权前置、停接与恢复顺序、断链保护及最终状态。
 */

import { Socket } from "node:net";
import { TLSSocket } from "node:tls";
import { expect, it } from "vitest";
import { link } from "../../scripts/cross-machine/live-link.ts";
import { loginBudget } from "../../scripts/cross-machine/login-budget.ts";
import {
  apiPhase,
  exerciseStages,
  productionWeb,
  runEditor
} from "../../scripts/cross-machine/workbench-stages.ts";
import { checkChapter } from "../../scripts/cross-machine/workbench-evidence.ts";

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
