/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：隔离核对写作机启动和退役的接线、归档微秒与本机停用，不执行部署和删卷。
 */
import { expect, test, vi } from "vitest";
import { digest } from "../../scripts/native/package.ts";
import { writerInstance } from "../../scripts/cross-machine/dedicated.ts";
import { writerDrivers, type LocalTasks } from "../../scripts/cross-machine/managed-service-round.ts";
import type { openWriterRegistrar } from "../../scripts/cross-machine/managed-service-pairing.ts";
import { parseHistory, referenceHash } from "../../scripts/cross-machine/removal-history.ts";

const io = vi.hoisted(() => ({ open: vi.fn(), history: vi.fn() }));
vi.mock("../../scripts/cross-machine/managed-service-pairing.ts", () => ({ openWriterRegistrar: io.open }));
vi.mock("../../scripts/cross-machine/managed-service-registry.ts", () => ({ serviceHistory: io.history }));

const run = "3".repeat(24);
const input = {
  run,
  build: "windows",
  round: 1,
  scenario: "workbench",
  candidate: digest("release"),
  pack: digest("installer")
} as const;
const rows = ["A", "E"].map((ch, i) => ({
  deviceId: "0195aaf0-0192-7000-8000-00000000000" + String(i),
  fingerprint: "SHA256:" + ch.repeat(43),
  created: "2026-01-01T00:00:00.000001Z",
  disabled: "2026-01-01T00:00:03.000001Z"
}));
const expected = referenceHash(rows);
const body = { machine: writerInstance, run, rows };
const archive = parseHistory(
  JSON.stringify({ ...body, sha256: digest(JSON.stringify(body)) }),
  writerInstance
);

function fixture() {
  io.open.mockReset();
  io.history.mockReset().mockReturnValue(archive);
  const idle = { history: undefined, expired: 0, pending: [], disabled: [] };
  const gate = new AbortController();
  const stopping = new AbortController();
  const fence = {
    confirmRegistration: vi.fn().mockResolvedValue(undefined),
    signal: gate.signal,
    check: () => {
      gate.signal.throwIfAborted();
    }
  };
  const progress: string[] = [];
  const mark = (name: string) => {
    progress.push(name);
  };
  const registrar = {
    pendingRegistration: vi.fn(),
    freeze: vi.fn(() => {
      mark("freeze");
      return Promise.resolve();
    }),
    remove: vi.fn((id: string) => {
      mark("remove-" + id);
      return Promise.resolve();
    }),
    activity: vi.fn(() => ({ ...idle, history: archive })),
    drain: vi.fn(() => {
      mark("drain");
      return Promise.resolve();
    })
  };
  io.open.mockImplementation(() => {
    mark("registrar");
    return Promise.resolve(registrar);
  });
  const tasks = {
    idle: vi.fn(() => true),
    prepare: vi.fn(() => {
      mark("prepare");
      return Promise.resolve({ run });
    }),
    launch: vi.fn<LocalTasks["launch"]>(async (_input, _fence, ready) => {
      mark("api");
      await ready();
    }),
    awaitCompletion: vi.fn<LocalTasks["awaitCompletion"]>(() => {
      mark("completion");
      return Promise.resolve();
    }),
    stopped: vi.fn(() => ({ run })),
    disabledRows: vi.fn(() => {
      mark("query");
      return Promise.resolve(structuredClone(rows));
    }),
    archive: vi.fn(() => {
      mark("archive");
      return Promise.resolve();
    }),
    removed: vi.fn<LocalTasks["removed"]>(() => {
      mark("ack");
      return Promise.resolve();
    }),
    audit: vi.fn(() => {
      mark("audit");
      return { run, production: true, workbench: true, charged: 0, unresolved: 0 };
    }),
    release: vi.fn(() => {
      mark("release");
      return Promise.resolve();
    }),
    contain: vi.fn(),
    drain: vi.fn().mockResolvedValue(undefined)
  } satisfies LocalTasks;
  const state = { expired: false, halted: false };
  const drivers = writerDrivers(tasks, {
    signal: stopping.signal,
    check: (original) => {
      expect(original).toBe(run);
      if (state.expired) throw new Error("expired");
    },
    pins: { gate: "gate", hostKey: "host" },
    idle: () => idle,
    halted: () => state.halted,
    hold: vi.fn()
  });
  async function begin() {
    await drivers.prepare(input, fence);
    await drivers.launch(input, fence);
    await drivers.freeze(run, gate.signal);
    for (const row of rows) await drivers.remove(row.deviceId, gate.signal);
  }
  return { progress, tasks, registrar, drivers, begin, fence, gate, stopping, state };
}

test.each(["expired", "halted", "freezing"])(
  "半安装只核对本轮账本、停用和退役状态，%s 时阻止发布",
  async (mode) => {
    const { drivers, fence, state, gate, registrar } = fixture();
    const full = vi.spyOn(fence, "check");
    await drivers.prepare(input, fence);
    await drivers.launch(input, fence);
    const pending = { run, verify: vi.fn() };
    registrar.pendingRegistration.mockReturnValueOnce(pending);
    expect(drivers.pendingRegistration()).toBe(pending);
    const permit = io.open.mock.calls[0]?.[2] as Parameters<typeof openWriterRegistrar>[2];
    full.mockClear();
    expect(() => {
      permit.checkPending();
    }).not.toThrow();
    if (mode === "expired") state.expired = true;
    if (mode === "halted") state.halted = true;
    let resume: () => void = () => {
      throw Error("missing freeze");
    };
    registrar.freeze.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        resume = resolve;
      })
    );
    const freezing = mode === "freezing" ? drivers.freeze(run, gate.signal) : undefined;
    try {
      expect(permit.signal.aborted).toBe(false);
      expect(() => {
        permit.checkPending();
      }).toThrow();
      expect(full).not.toHaveBeenCalled();
    } finally {
      resume();
      await freezing;
    }
  }
);

test("建库与 API 启动后才开登记，移除、独立归档、正常退出均不能提前删卷", async () => {
  const { drivers, tasks, begin, fence, progress } = fixture();
  expect(drivers.idle()).toBe(true);
  await begin();
  expect(drivers.idle()).toBe(false);
  await expect(drivers.release(run, fence)).rejects.toThrow();
  await drivers.archive(rows, expected);
  expect(tasks.removed).toHaveBeenCalledTimes(1);
  expect(tasks.removed.mock.calls[0]?.[0]).toBe(expected);
  expect(tasks.removed.mock.calls[0]?.[1].signal.aborted).toBe(false);
  expect(tasks.release).not.toHaveBeenCalled();
  expect(drivers.audit(run).unresolved).toBe(0);
  await expect(drivers.release("7".repeat(24), fence)).rejects.toThrow();
  await drivers.release(run, fence);
  expect(progress).toEqual([
    "prepare",
    "api",
    "registrar",
    "freeze",
    "completion",
    ...rows.map((r) => "remove-" + r.deviceId),
    "archive",
    "query",
    "ack",
    "audit",
    "release",
    "drain"
  ]);
  expect(drivers.idle()).toBe(true);
  await expect(drivers.release(run, fence)).rejects.toThrow();
  expect(tasks.release).toHaveBeenCalledTimes(1);
});
test.each(["missing", "old", "microsecond", "abort", "lost", "late"] as const)(
  "归档后 %s 即停，不签发回收",
  async (mode) => {
    const { begin, drivers, tasks, fence, stopping } = fixture();
    await begin();
    if (mode === "missing") io.history.mockReturnValueOnce(undefined);
    if (mode === "old") io.history.mockReturnValueOnce({ ...archive, run: "9".repeat(24) });
    if (mode === "microsecond")
      tasks.disabledRows.mockResolvedValueOnce(
        rows.map((r) => ({ ...r, disabled: "2026-01-01T00:00:03.000002Z" }))
      );
    if (mode === "abort")
      tasks.archive.mockImplementationOnce(() => {
        stopping.abort();
        return Promise.resolve();
      });
    if (mode === "lost") tasks.removed.mockRejectedValueOnce(Error("unconfirmed"));
    if (mode === "late")
      tasks.removed.mockImplementationOnce(() => {
        io.history.mockReturnValue(undefined);
        return Promise.resolve();
      });
    await expect(drivers.archive(rows, expected)).rejects.toThrow();
    expect(tasks.removed).toHaveBeenCalledTimes(mode === "late" || mode === "lost" ? 1 : 0);
    await expect(drivers.release(run, fence)).rejects.toThrow();
    expect(tasks.release).not.toHaveBeenCalled();
    expect(drivers.idle()).toBe(false);
  }
);
test("删卷前重新核对封存摘要和停用，不能接管异轮", async () => {
  const { begin, drivers, tasks, fence, stopping } = fixture();
  await begin();
  await drivers.archive(rows, expected);
  io.history.mockReturnValueOnce({ ...archive, sha256: digest("other") });
  await expect(drivers.release(run, fence)).rejects.toThrow();
  stopping.abort();
  await expect(drivers.release(run, fence)).rejects.toThrow();
  expect(tasks.release).not.toHaveBeenCalled();
});
test("启动期间收到停止，迟到的 API 就绪不能开窗或重复建库", async () => {
  const { drivers, tasks, fence, stopping } = fixture();
  tasks.launch.mockImplementationOnce(async (_, scope, ready) => {
    stopping.abort();
    expect(scope.signal.aborted).toBe(true);
    await ready();
  });
  await drivers.prepare(input, fence);
  await expect(drivers.launch(input, fence)).rejects.toThrow();
  await expect(drivers.prepare(input, fence)).rejects.toThrow();
  expect(io.open).not.toHaveBeenCalled();
  expect(tasks.prepare).toHaveBeenCalledTimes(1);
  expect(drivers.halted()).toBe(true);
});
test("服务停止传播一次，两边都收尾，登记器排空失败不能报成功", async () => {
  const { begin, drivers, tasks, registrar } = fixture();
  await begin();
  registrar.drain.mockRejectedValueOnce(Error("hold"));
  drivers.contain();
  drivers.contain();
  await expect(drivers.drain()).rejects.toThrow();
  expect(tasks.contain).toHaveBeenCalledTimes(1);
  expect(tasks.drain).toHaveBeenCalledTimes(1);
  expect(registrar.drain).toHaveBeenCalledTimes(1);
});

test.each(["expired", "halted"])("等待原站完成帧时 %s，迟到的完整帧不授予移除权", async (mode) => {
  const f = fixture();
  await f.drivers.prepare(input, f.fence);
  await f.drivers.launch(input, f.fence);
  f.tasks.awaitCompletion.mockImplementationOnce(() => {
    if (mode === "expired") f.state.expired = true;
    else f.state.halted = true;
    return Promise.resolve();
  });
  await expect(f.drivers.freeze(run, f.gate.signal)).rejects.toThrow();
  expect(f.tasks.awaitCompletion).toHaveBeenCalledOnce();
  f.state.expired = f.state.halted = false;
  await expect(f.drivers.remove("id", f.gate.signal)).rejects.toThrow();
  expect(f.registrar.remove).not.toHaveBeenCalled();
  expect(f.tasks.archive).not.toHaveBeenCalled();
  expect(f.tasks.release).not.toHaveBeenCalled();
});
