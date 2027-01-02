/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：以两个本机入口和独立 SQLite 连接核实进程所有权、原截止点和重启边界。
 */

import { afterEach, it, expect, vi } from "vitest";
import {
  mkdtempSync,
  mkdirSync,
  realpathSync,
  rmSync,
  readFileSync,
  existsSync,
  writeFileSync,
  linkSync
} from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import type * as Os from "node:os";
import { CliSessionStatusSchema, createUuidV7 as uuid } from "@narrative-maestro/shared";
import { example } from "../../scripts/native-check/writing.ts";
import {
  client,
  notice,
  digest,
  ownerOf,
  receipt,
  encode,
  installPath,
  type Registration
} from "../../scripts/native/package.ts";
import { ReminderIndex } from "../../scripts/native/reminder-index.ts";
import { commitUpgrade, plan } from "../../scripts/native/install.ts";
import { vaultEnvironment } from "../../scripts/native/windows-vault.ts";
import { spawn } from "node:child_process";
import { foregroundChecks } from "../../scripts/native/reminder-foreground.ts";
import type { Decision, Notice } from "../../scripts/native/reminder.ts";
import { serveReminders } from "../../scripts/native/reminder-service.ts";
import { setTimeout as wait } from "node:timers/promises";
import { sampleDevice } from "./device-sample.ts";

const profile = vi.hoisted(() => ({ home: "" }));
vi.mock("node:os", async (load) => ({
  ...(await load<typeof Os>()),
  homedir: () => profile.home
}));

const roots: string[] = [];
afterEach(() => {
  profile.home = "";
  vi.useRealTimers();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function setup() {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), "nm-remind-")));
  roots.push(home);
  function entry(name: string) {
    const root = join(home, name);
    const path = installPath(root, "1.0.0");
    mkdirSync(dirname(path), { recursive: true });
    const { answer, entry_id } = sampleDevice();
    const { device_id, host, port, account, host_key } = answer.data;
    const row: Registration = {
      path,
      entry: {
        entry_id,
        assistant: "antigravity",
        target: { kind: "ssh", name: "仅测试的写作机", device_id, host, port, account, host_key }
      },
      package: {
        version: "1.0.0",
        arch: "x64",
        platform: process.platform === "linux" ? "linux" : "win32",
        protocol: 2,
        files: { [client]: digest("程序"), [notice]: digest("说明") }
      }
    };
    writeFileSync(join(root, receipt), encode(row));
    writeFileSync(path, "程序");
    return row;
  }
  const row = entry("用户 甲"),
    other = entry("用户 乙");
  const index = new ReminderIndex(home),
    peer = new ReminderIndex(home);
  const until = new Date(Date.now() + 3600000).toISOString();
  return { index, peer, row, other, until, home };
}
it.runIf(process.platform === "win32")("保留原入口升级只清理本安装旧调度，发布失败不清理", () => {
  const { home, index, row, other, until } = setup();
  profile.home = home;
  writeFileSync(join(dirname(row.path), notice), "说明");
  const first = uuid(),
    second = uuid(),
    foreign = uuid(),
    sibling = uuid();
  index.arm(row, first, until);
  index.arm(row, second, until);
  index.arm(other, foreign, until);
  index.arm({ ...row, entry: { ...row.entry, entry_id: uuid() } }, sibling, until);
  const root = dirname(dirname(row.path));
  const job = plan(root, { ...row.package, version: "1.1.0" }, row, row.entry);
  const before = index.list();
  expect(before).toHaveLength(4);
  expect(() => {
    commitUpgrade(job, () => {
      throw Error("登记失败");
    });
  }).toThrow("登记失败");
  expect(index.list()).toEqual(before);
  commitUpgrade(job, () => {
    if (!job.next) throw Error("缺少新版");
    writeFileSync(join(root, receipt), encode(job.next));
  });
  expect(
    index
      .list()
      .map((job) => job.id)
      .sort()
  ).toEqual([foreign, sibling].sort());
});
it("最后一份旧调度清除后不可沿用启动票，重复清理不影响其他安装", () => {
  const { index, row, other, until } = setup();
  const old = index.arm(row, uuid(), until);
  if (!old) throw Error("缺少旧票");
  index.retireInstallation(row);
  expect(index.list()).toEqual([]);
  const next = index.arm(other, uuid(), until);
  if (!next) throw Error("缺少新票");
  index.retireInstallation(row);
  try {
    expect(index.take(old)).toBe(false);
    expect(index.take(next)).toBe(true);
  } finally {
    index.release();
  }
});
it("同用户多个入口只有一个进程持有调度，原进程释放前新加入的授权仍有归属", () => {
  const { index, peer, row, other, until } = setup();
  const a = uuid(),
    b = uuid(),
    c = uuid();
  expect(index.running()).toBeUndefined();
  expect(existsSync(index.dir)).toBe(false);
  const key = index.arm(row, a, until);
  if (!key) throw new Error("缺少启动凭据");
  expect(peer.arm(other, b, until)).toBe(key);
  expect(index.take("错误")).toBe(false);
  expect(index.take(key)).toBe(true);
  try {
    expect(peer.take(key)).toBe(false);
    expect(peer.running()).toBe(process.pid);
    expect(peer.arm(row, c, until)).toBeUndefined();
    expect(index.list().length).toBe(3);
    peer.remove(a, ownerOf(row));
    peer.remove(b, ownerOf(other));
    expect(index.release(true)).toBe(false);
    peer.remove(c, ownerOf(other));
    expect(index.list().map((x) => x.id)).toEqual([c]);
    peer.remove(c, ownerOf(row));
    expect(index.release(true)).toBe(true);
    expect(peer.running()).toBeUndefined();
    expect(peer.take(key)).toBe(false);
  } finally {
    index.release();
    peer.release();
  }
});
it("重启不主动运行，下次使用核对后的原委托去重，记录不含设备或书稿", () => {
  const { index, peer, row, until } = setup(),
    id = uuid();
  const key = index.arm(row, id, until);
  if (!key) throw new Error("没有登记");
  try {
    expect(index.take(key)).toBe(true);
    const task = index.list()[0];
    if (!task) throw new Error("任务丢失");
    const mark = Date.parse(until);
    expect(index.claim(task, mark)).toBe(true);
    expect(peer.claim(task, mark)).toBe(false);
    index.release();
    expect(peer.running()).toBeUndefined();
    const next = peer.arm(row, id, until);
    if (!next) throw new Error("未主动恢复");
    expect(next !== key).toBe(true);
    expect(peer.take(next)).toBe(true);
    expect(peer.claim(task, mark)).toBe(false);
    expect(peer.claim(task, mark + 60000)).toBe(false);
    peer.update(task, new Date(mark + 60000).toISOString());
    expect(peer.claim(task, mark + 60000)).toBe(true);
    expect(index.claim(task, mark)).toBe(false);
    const record = readFileSync(join(index.dir, "checks"));
    for (const text of ["原授权号和截止点", "127.0.0.1", "仅测试的写作机", "ssh-ed25519", "antigravity"])
      expect(record.includes(text)).toBe(false);
  } finally {
    index.release();
    peer.release();
  }
});
it("据原快照复核到更早的截止应提前提醒，迟到的旧快照不能撤销其他进程的新结果", () => {
  const { index, peer, row, until } = setup();
  const id = uuid();
  index.arm(row, id, until);
  const original = index.list()[0];
  if (!original) throw new Error("缺少首次记录");
  const earlier = new Date(Date.now() + 120000).toISOString();
  index.update(original, earlier);
  expect(peer.list().map((j) => j.until)).toEqual([earlier]);
  expect(index.claim(original, Date.parse(earlier))).toBe(true);
  const later = new Date(Date.parse(until) + 300000).toISOString();
  peer.arm(row, id, later);
  index.update(original, until);
  expect(peer.list().map((j) => j.until)).toEqual([later]);
  expect(index.claim(original, Date.parse(until))).toBe(false);
});

it("拒绝回环、过期票据、已撤回时的启动与越过链接的索引", () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const { index, row, until, home } = setup();
  const id = uuid();
  expect(
    index.arm({ ...row, entry: { ...row.entry, target: { kind: "local", port: 3011 } } }, id, until)
  ).toBeUndefined();
  expect(index.arm(row, id, new Date().toISOString())).toBeUndefined();
  expect(existsSync(index.dir)).toBe(false);
  const key = index.arm(row, id, until);
  if (!key) throw new Error("缺少启动凭据");
  vi.setSystemTime(Date.now() + 31000);
  expect(index.take(key)).toBe(false);
  const second = index.arm(row, id, until);
  if (!second) throw new Error("缺少新凭据");
  index.remove(id, ownerOf(row));
  expect(index.take(second)).toBe(false);
  linkSync(join(index.dir, "checks"), join(home, "副本"));
  expect(() => index.list()).toThrow();
});

function windowProbe() {
  const views: (Notice | undefined)[] = [];
  let click: (choice: Decision) => void = () => undefined,
    closed = false;
  return {
    views,
    choose(choice: Decision) {
      click(choice);
    },
    get closed() {
      return closed;
    },
    desk: {
      view: () => (view: Notice | undefined, respond: (choice: Decision) => void) => {
        views.push(view);
        click = respond;
      },
      close: () => {
        closed = true;
        return Promise.resolve();
      }
    }
  };
}
async function checkQueue(scope: "project" | "catalog") {
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
  const { row, index } = setup(),
    session_id = uuid();
  const screen = windowProbe();
  const binding = {
    session_id,
    assistant: row.entry.assistant,
    device_name: "测试",
    mode: "foreground"
  } as const;
  const { allowed } = example();
  const expires_at = new Date(Date.now() + 120000).toISOString();
  const active = CliSessionStatusSchema.parse({
    ...(scope === "project" ? allowed : {}),
    scope,
    binding,
    expires_at
  });
  const minimal = {
    scope,
    binding,
    expires_at,
    grant_id: allowed.grant_id,
    ...(scope === "project" ? { title: allowed.title } : {})
  };
  let stop: (() => void) | undefined, release: Promise<void> | undefined;
  const orders: string[] = [];
  function waitCommand() {
    release = new Promise<void>((done) => {
      stop = done;
    });
  }
  const control = new AbortController();
  const notices = foregroundChecks(
    {
      registration: row,
      session_id,
      secret: Buffer.alloc(32, 1),
      signal: control.signal,
      ssh: {
        exchange: async (raw) => {
          orders.push("minimal");
          expect(raw.includes('"payload":{"for_renewal":true}')).toBe(true);
          expect(raw.includes('"op":"status"')).toBe(true);
          await release;
          return Buffer.from(
            JSON.stringify({
              data: minimal,
              meta: { trace_id: uuid(), request_id: uuid() }
            })
          );
        },
        close: () => Promise.resolve()
      }
    },
    screen.desk
  );
  try {
    await notices.run(() => Promise.resolve({ error_code: "cli.grant_invalid" }));
    await notices.run(() => Promise.resolve({ state: "pending", pending_until: expires_at }));
    await vi.advanceTimersByTimeAsync(1);
    expect(orders).toHaveLength(0);
    expect(screen.views).toHaveLength(0);
    waitCommand();
    await notices.run(() => Promise.resolve(active));
    const work = notices.run(() => {
      orders.push("book");
      return Promise.resolve(active);
    });
    await vi.advanceTimersByTimeAsync(1);
    expect(orders).toEqual(["minimal"]);
    stop?.();
    await work;
    expect(orders).toEqual(["minimal", "book"]);
    await vi.advanceTimersByTimeAsync(1);
    expect(screen.views).toEqual([{ kind: "offer", until: Date.parse(expires_at) }]);
    screen.choose("open");
    await vi.advanceTimersByTimeAsync(1);
    expect(screen.views.at(-1)).toEqual({ kind: "review", current: minimal, until: Date.parse(expires_at) });
    waitCommand();
    const blocked = notices.run(async () => {
      orders.push("book");
      await release;
      return active;
    });
    await vi.advanceTimersByTimeAsync(50000);
    expect(orders).toEqual(["minimal", "book", "minimal", "book"]);
    control.abort();
    stop?.();
    await blocked;
  } finally {
    stop?.();
    await notices.close();
  }
  expect(orders).toHaveLength(4);
  expect(existsSync(index.dir)).toBe(false);
  expect(vi.getTimerCount()).toBe(0);
  expect(screen.closed).toBe(true);
}
it.each(["project", "catalog"] as const)(
  "前台 %s 确认授权后只用原连接排队核对，关闭时取消尚未发送的请求",
  checkQueue
);
it.each([-500, 0, 2000])("失联后在旧截止点偏移 %i 毫秒核实网页续期，只恢复一份调度", async (delay) => {
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
  const { row } = setup(),
    screen = windowProbe(),
    control = new AbortController();
  const session_id = uuid(),
    grant_id = uuid();
  const binding = {
    session_id,
    assistant: row.entry.assistant,
    device_name: "测试",
    mode: "foreground"
  } as const;
  const old = new Date(Date.now() + 3000).toISOString();
  const renewed = new Date(Date.now() + 200000).toISOString();
  let online = false;
  const exchange = vi.fn(() => {
    if (!online) return Promise.reject(new Error("暂时失联"));
    return Promise.resolve(
      Buffer.from(
        JSON.stringify({
          data: { grant_id, scope: "catalog", binding, expires_at: renewed },
          meta: { trace_id: uuid(), request_id: uuid() }
        })
      )
    );
  });
  const checks = foregroundChecks(
    {
      registration: row,
      session_id,
      secret: Buffer.alloc(32, 1),
      signal: control.signal,
      ssh: { exchange, close: () => Promise.resolve() }
    },
    screen.desk
  );
  const status = (expires_at: string) =>
    checks.run(() => Promise.resolve({ scope: "catalog", binding, expires_at }));
  try {
    await status(old);
    await vi.advanceTimersByTimeAsync(3000 + delay);
    expect(screen.views[0]).toEqual({ kind: "unknown", until: Date.parse(old) });
    if (delay >= 0) expect(screen.views.at(-1)).toBeUndefined();
    expect(exchange).toHaveBeenCalledTimes(1);
    online = true;
    await checks.run(() => Promise.resolve({ error_code: "system.dependency_unavailable" }));
    await checks.run(() => Promise.resolve({ state: "pending", pending_until: renewed }));
    expect(exchange).toHaveBeenCalledTimes(1);
    await status(renewed);
    await status(renewed);
    await vi.advanceTimersByTimeAsync(70000);
    expect(exchange).toHaveBeenCalledTimes(3);
    expect(screen.views.slice(1)).toEqual([undefined, { kind: "offer", until: Date.parse(renewed) }]);
    expect(vi.getTimerCount()).toBe(1);
  } finally {
    control.abort();
    await checks.close();
  }
  expect(vi.getTimerCount()).toBe(0);
  expect(screen.closed).toBe(true);
});

it("一台写作机失联不阻塞另一份提醒。终端退出不影响独立模式，注销取消读取并回收持锁进程", async () => {
  const { row, other, index, peer } = setup(),
    a = uuid(),
    b = uuid(),
    control = new AbortController();
  const until = new Date(Date.now() + 180000).toISOString();
  const key = index.arm(row, a, until);
  peer.arm(other, b, until);
  if (!key || !index.take(key)) throw new Error("未持有调度");
  let cancelled = false,
    calls = 0;
  const screen = windowProbe();
  const task = serveReminders(
    index,
    control.signal,
    (job) => ({
      channel(signal) {
        return {
          status: () => {
            calls++;
            if (job.id === a)
              return new Promise((resolve) => {
                signal.addEventListener(
                  "abort",
                  () => {
                    cancelled = true;
                    resolve("unknown");
                  },
                  { once: true }
                );
              });
            return Promise.resolve({
              binding: {
                session_id: job.id,
                assistant: "antigravity",
                device_name: "测试",
                mode: "independent"
              },
              grant_id: uuid(),
              expires_at: until,
              scope: "catalog"
            });
          },
          continueAfterClick: () => {
            throw new Error("没有点击");
          }
        };
      },
      revoked() {
        throw new Error("本机结束不能冒充写作机撤权");
      }
    }),
    screen.desk
  );
  try {
    await vi.waitFor(() => {
      expect(screen.views.at(-1)?.kind).toBe("offer");
    });
    expect(calls).toBe(2);
    peer.remove(a, ownerOf(row));
    await vi.waitFor(
      () => {
        expect(cancelled).toBe(true);
      },
      { timeout: 1800 }
    );
    expect(peer.running()).toBe(process.pid);
    peer.remove(b, ownerOf(other));
    await vi.waitFor(
      () => {
        expect(screen.closed).toBe(true);
      },
      { timeout: 1800 }
    );
    expect(peer.running()).toBeUndefined();
    expect(screen.views.at(-1)).toBeUndefined();
    await wait(40);
    expect(calls).toBe(2);
  } finally {
    control.abort();
    await task;
  }
});

it("真实进程并发领取、崩溃释放锁，重启无命令时不自启，下一次核对才恢复", async () => {
  const { row, index, until, home } = setup(),
    id = uuid();
  const start = (key: string) => {
    const child = spawn(process.execPath, [join(import.meta.dirname, "reminder-process.ts"), home], {
      shell: false,
      env: {
        ...(process.platform === "win32" ? vaultEnvironment() : {}),
        NM_TEST_TICKET: key,
        NODE_ENV: "test"
      },
      stdio: ["pipe", "pipe", "ignore"],
      windowsHide: true
    });
    let result = "";
    const failed = () => {
      result = "failed";
    };
    child.on("error", failed);
    child.stdin.on("error", failed);
    child.stdout.on("error", failed);
    child.stdout.on("data", (b: Buffer) => {
      result = (result + b.toString("ascii")).slice(0, 32);
    });
    const done = new Promise<number | null>((resolve) => {
      child.once("close", resolve);
    });
    return {
      child,
      done,
      get result() {
        return result;
      }
    };
  };
  const key = index.arm(row, id, until);
  if (!key) throw new Error("未启动");
  const procs = [start(key), start(key), start(key)];
  try {
    for (const task of procs) task.child.stdin.end();
    await vi.waitFor(
      () => {
        expect(procs.map((t) => t.result).sort()).toEqual(["active\n", "skip\n", "skip\n"]);
      },
      { timeout: 7500 }
    );
    const owner = procs.find((t) => t.result === "active\n");
    if (!owner) throw new Error("没有持锁进程");
    expect(index.running()).toBe(owner.child.pid);
    owner.child.kill("SIGKILL");
    await owner.done;
    expect(index.running()).toBeUndefined();
    await wait(80);
    expect(index.running()).toBeUndefined();
    expect(index.take(key)).toBe(false);
    const fresh = index.arm(row, id, until);
    if (!fresh) throw new Error("不能恢复");
    const again = start(fresh);
    procs.push(again);
    again.child.stdin.end();
    await vi.waitFor(
      () => {
        expect(again.result).toBe("active\n");
      },
      { timeout: 6000 }
    );
    expect(index.running()).toBe(again.child.pid);
    index.remove(id, ownerOf(row));
    expect(await again.done).toBe(0);
    expect(index.running()).toBeUndefined();
  } finally {
    for (const { child } of procs)
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await Promise.allSettled(procs.map((r) => r.done));
  }
}, 32000);

it.each(["读取列表之前", "读取列表之后"])(
  "独立命令在%s证实新的截止，旧任务的到期退出不能删掉新排程",
  async (order) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { row, index, peer } = setup();
    const id = uuid(),
      grant = uuid(),
      control = new AbortController();
    const old = new Date(Date.now() + 2000).toISOString();
    const next = new Date(Date.now() + 240000).toISOString();
    const key = index.arm(row, id, old);
    if (!key || !index.take(key)) throw new Error("缺少调度");
    const screen = windowProbe();
    const list = index.list.bind(index);
    let reads = 0,
      inserted = false;
    const advance = () => {
      if (inserted) return;
      inserted = true;
      peer.arm(row, id, next);
    };
    const pause = vi.spyOn(index, "list").mockImplementation(() => {
      const jobs = list();
      if (reads === 1 && order === "读取列表之后") advance();
      return jobs;
    });
    const runner = serveReminders(
      index,
      control.signal,
      () => ({
        channel: () => ({
          status: () => {
            reads++;
            if (reads === 1) {
              vi.setSystemTime(Date.now() + 2100);
              if (order === "读取列表之前") advance();
            }
            return Promise.resolve({
              grant_id: grant,
              scope: "catalog",
              binding: { session_id: id, assistant: "antigravity", device_name: "测试", mode: "independent" },
              expires_at: reads === 1 ? old : next
            });
          },
          continueAfterClick: () => Promise.reject(new Error("没有点击"))
        }),
        revoked: () => {
          throw new Error("没有撤权");
        }
      }),
      screen.desk
    );
    try {
      await vi.waitFor(
        () => {
          expect(screen.closed || reads > 1).toBe(true);
        },
        { timeout: 3500 }
      );
      expect(inserted).toBe(true);
      expect(peer.list().map((j) => j.until)).toEqual([next]);
      expect(peer.running()).toBe(process.pid);
      expect(screen.views).toEqual([{ kind: "offer", until: Date.parse(next) }]);
      expect(reads).toBe(2);
      peer.remove(id, ownerOf(row));
      await vi.waitFor(
        () => {
          expect(screen.closed).toBe(true);
        },
        { timeout: 1800 }
      );
    } finally {
      pause.mockRestore();
      control.abort();
      await runner;
    }
  }
);

it("前台先直接查书时，最小状态查询不能拖住已完成的命令，且首次只查一次", async () => {
  const { row } = setup(),
    session_id = uuid(),
    control = new AbortController(),
    screen = windowProbe();
  const active = {
    grant_id: uuid(),
    scope: "catalog",
    expires_at: new Date(Date.now() + 180000).toISOString(),
    binding: { session_id, assistant: "antigravity", device_name: "测试", mode: "foreground" }
  };
  const page = { items: [], next_cursor: null };
  let release!: () => void,
    reads = 0,
    returned = false;
  const pending = new Promise<void>((done) => {
    release = done;
  });
  const reminders = foregroundChecks(
    {
      registration: row,
      session_id,
      secret: Buffer.alloc(32, 1),
      signal: control.signal,
      ssh: {
        exchange: async () => {
          reads++;
          await pending;
          return Buffer.from(
            JSON.stringify({ data: active, meta: { trace_id: uuid(), request_id: uuid() } })
          );
        },
        close: () => Promise.resolve()
      }
    },
    screen.desk
  );
  const command = reminders
    .run(() => Promise.resolve(page))
    .then((reply) => {
      returned = reply === page;
    });
  try {
    await vi.waitFor(() => {
      expect(reads).toBe(1);
    });
    const before = returned;
    release();
    await command;
    await vi.waitFor(() => {
      expect(screen.views.at(-1)?.kind).toBe("offer");
    });
    expect({ before, reads }).toEqual({ before: true, reads: 1 });
  } finally {
    release();
    control.abort();
    await reminders.close();
    await command;
  }
});
