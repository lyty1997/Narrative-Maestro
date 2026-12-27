/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：核对协作提醒的最小窗口输入、按钮版本和临时子进程回收。
 */

import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, expect, vi } from "vitest";
import { createUuidV7, CLI_SHUTDOWN_MS } from "@narrative-maestro/shared";
import { digest, windowsReminder } from "../../scripts/native/package.ts";
import {
  displayFrame,
  noticeInput,
  ReminderDesk,
  verifiedWindow
} from "../../scripts/native/reminder-window.ts";

const until = Date.parse("2026-12-22T11:00:00.000Z");
it("只有主动查看能显示分享范围，绝不传递授权号、会话号或未转义换行和方向标记", () => {
  const base = {
    grant_id: createUuidV7(),
    expires_at: new Date(until).toISOString(),
    binding: {
      session_id: createUuidV7(),
      device_name: "设备\r\n\u202e乙",
      assistant: "antigravity",
      mode: "independent"
    }
  } as const;
  const current = { ...base, scope: "project", title: "甲\u2028中\u0000文\u2029" } as const;
  for (const kind of ["offer", "checking", "signing", "unknown", "web", "updated"] as const)
    expect(displayFrame(12, 13, { kind, until })).toBe(["12", "13", kind, until, "\n"].join("\t"));
  expect(displayFrame(12, 14)).toBe("12\t14\thide\t0\t\n");
  for (const value of [current, { ...base, scope: "catalog" as const }]) {
    const line = displayFrame(12, 15, { kind: "review", until, current: value });
    const info = Buffer.from(line.split("\t")[4] ?? "", "base64").toString("utf8");
    expect(info.split("\r\n")).toHaveLength(4);
    expect(info).toContain("Antigravity");
    expect(info).toContain("设备\\u{d}\\u{a}\\u{202e}乙");
    expect(info).not.toContain(value.grant_id);
    expect(info).not.toContain(value.binding.session_id);
    expect(info).toContain(value.scope === "catalog" ? "仅限已分享的书名" : "甲\\u{2028}中\\u{0}文\\u{2029}");
  }
  expect(() =>
    displayFrame(1, 1, { kind: "review", until, current: { ...current, title: "甲".repeat(40000) } })
  ).toThrow(/过长/u);
});

it("输入可分段或连帧，只允许有界的十进制正整数和四个既定动作", () => {
  const calls = vi.fn();
  const feed = noticeInput(calls);
  for (const byte of Buffer.from("1\t2\topen\r\n")) feed(Buffer.from([byte]));
  feed(Buffer.from("3\t4\tcontinue\n5\t6\tdismiss\n7\t8\trefresh\n"));
  expect(calls.mock.calls).toEqual([
    [1, 2, "open"],
    [3, 4, "continue"],
    [5, 6, "dismiss"],
    [7, 8, "refresh"]
  ]);
  for (const bad of [
    "\n",
    "0\t1\topen\n",
    "01\t2\topen\n",
    "1\t-2\tdismiss\n",
    "1\t2\topen\r\r\n",
    "1\t2\tstatus\n",
    "1\t1\tcontinue\t1\n",
    "1\t2\t按钮",
    "12345678901\t1\topen\n"
  ])
    expect(() => {
      noticeInput(calls)(Buffer.from(bad));
    }).toThrow(/窗口动作/u);
  feed(Buffer.alloc(40, 49));
  expect(() => {
    feed(Buffer.from("1"));
  }).toThrow(/超限/u);
  expect(calls).toHaveBeenCalledTimes(4);
});

it("启动前复核同版本窗口摘要，有外部配置或内容变更时中止", () => {
  const root = mkdtempSync(join(tmpdir(), "nm-window-"));
  const exe = join(root, windowsReminder);
  try {
    writeFileSync(exe, "v1");
    expect(verifiedWindow(root, digest("v1"))).toBe(exe);
    writeFileSync(exe, "v2");
    expect(() => verifiedWindow(root, digest("v1"))).toThrow();
    writeFileSync(exe + ".config", "");
    expect(() => verifiedWindow(root, digest("v2"))).toThrow();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function form(source: string) {
  return spawn(process.execPath, ["-e", source], {
    stdio: ["pipe", "pipe", "ignore"],
    shell: false,
    windowsHide: true
  });
}

it("共用一个子窗口，只处理当前按钮，最后关闭后回收", async () => {
  const open = vi.fn(() =>
    form(String.raw`
    require("node:readline").createInterface({input:process.stdin}).on("line",line=>{
      if(line.startsWith("1\t3\t")) process.stdout.write("1\t1\topen\n2\t2\topen\n1\t3\tdismiss\n");
    });
  `)
  );
  const desk = new ReminderDesk(open);
  const a = desk.view(),
    b = desk.view();
  const stale = vi.fn(),
    current = vi.fn(),
    other = vi.fn();
  try {
    a({ kind: "offer", until }, stale);
    b({ kind: "offer", until }, other);
    a({ kind: "checking", until }, current);
    await vi.waitFor(
      () => {
        expect(current).toHaveBeenCalledWith("dismiss");
      },
      { timeout: 4000 }
    );
    expect(stale).not.toHaveBeenCalled();
    expect(other.mock.calls).toEqual([["open"]]);
    a(undefined, current);
    b(undefined, other);
  } finally {
    await desk.close();
  }
  expect(open).toHaveBeenCalledTimes(1);
  expect(open.mock.results[0]?.value).toMatchObject({ exitCode: 0 });
});

it(
  "子窗口输出非法动作并拒绝退出时，只撤销提示，回收该子进程",
  async () => {
    const child = form(
      'process.stdin.once("data",()=>process.stdout.write("1\\t1\\tinvalid\\n"));setInterval(()=>{},1000)'
    );
    const err = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const desk = new ReminderDesk(() => child);
    const respond = vi.fn();
    try {
      desk.view()({ kind: "offer", until }, respond);
      await vi.waitFor(
        () => {
          expect(respond.mock.calls).toEqual([["dismiss"]]);
        },
        { timeout: 4000 }
      );
    } finally {
      await desk.close();
      err.mockRestore();
    }
    expect(child.killed).toBe(true);
  },
  CLI_SHUTDOWN_MS + 7500
);

it("同一张卡片切到等待验证后仍接收刚发出的关闭和锁屏，旧卡片不能控制下一轮", async () => {
  const child = form(String.raw`
    const send=(s)=>process.stdout.write(s);
    require("node:readline").createInterface({input:process.stdin}).on("line",line=>{
      if(line.startsWith("1\t1\t"))send("1\t1\topen\n1\t1\tcontinue\n1\t1\tdismiss\n");
      if(line.startsWith("1\t5\t"))send("1\t1\tdismiss\n1\t5\topen\n1\t5\trefresh\n");
    });
  `);
  const desk = new ReminderDesk(() => child);
  const current = desk.view(),
    other = desk.view();
  const calls: string[] = [];
  const wait = (choice: string) => {
    calls.push(choice);
    if (choice === "open") current({ kind: "checking", until }, wait);
  };
  try {
    current({ kind: "offer", until }, wait);
    other({ kind: "offer", until }, () => undefined);
    await vi.waitFor(
      () => {
        expect(calls).toEqual(["open", "dismiss"]);
      },
      { timeout: 2000 }
    );
    current(undefined, wait);
    current({ kind: "offer", until: until + 60000 }, wait);
    await vi.waitFor(
      () => {
        expect(calls).toEqual(["open", "dismiss", "open", "refresh"]);
      },
      { timeout: 2000 }
    );
  } finally {
    await desk.close();
  }
});
