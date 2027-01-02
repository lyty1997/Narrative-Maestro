/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：用独立浏览器连接已配对的真实网关，关闭上下文后重新开进程核对授权。
 */
import { spawn } from "node:child_process";
import { dirname } from "node:path";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { randomBytes } from "node:crypto";
import { chromium, type Page } from "playwright-core";
import { checkDevice, checkIsolation, empty, invoke, request, readOnly, type Device } from "./client.ts";
import { guard, type Check } from "./lab.ts";
import { endCreation, firstLogin, share, type Author, type Reopen } from "./pages.ts";
import { editorRound } from "./creative.ts";
import type { Steps } from "./editor-exercises.ts";
import { closeOnAbort } from "./batch-lifetime.ts";

async function workbench<T>(
  d: Device,
  signal: AbortSignal | undefined,
  act: (page: Page) => Promise<T>
): Promise<T> {
  signal?.throwIfAborted();
  checkDevice(d);
  const proc = spawn(d.exe, ["__workbench"], {
    cwd: dirname(d.exe),
    windowsHide: true,
    stdio: ["pipe", "pipe", "ignore"],
    timeout: 180000
  });
  const lines = createInterface({ input: proc.stdout });
  const closed = new Promise<void>((done) =>
    proc.once("close", () => {
      lines.close();
      done();
    })
  );
  proc.on("error", () => {
    lines.close();
  });
  proc.stdin.on("error", () => {
    lines.close();
  });
  try {
    const until = AbortSignal.timeout(30000);
    const ready = await Promise.race([
      once(lines, "line", { signal: signal ? AbortSignal.any([until, signal]) : until }),
      closed
    ]);
    signal?.throwIfAborted();
    const url: unknown = ready?.[0];
    guard(typeof url === "string" && /^http:\/\/nm-[a-f0-9]{32}\.localhost:\d{1,5}$/u.test(url));
    const browser = await chromium.launch({ channel: "msedge", chromiumSandbox: true });
    const closeBrowser = closeOnAbort(signal, () => browser.close());
    try {
      signal?.throwIfAborted();
      const context = await browser.newContext({ acceptDownloads: false });
      try {
        const page = await context.newPage();
        page.setDefaultTimeout(15000);
        await page.goto(url + "/projects");
        guard(new URL(page.url()).origin === url);
        signal?.throwIfAborted();
        const result = await act(page);
        signal?.throwIfAborted();
        return result;
      } finally {
        await context.close();
      }
    } finally {
      await closeBrowser();
    }
  } finally {
    proc.stdin.end();
    await closed;
    guard(proc.exitCode === 0);
  }
}
export async function enrollment(
  check: Check,
  d: Device,
  a: Author,
  codes: { old: string; setup: string },
  report?: (stage: string) => void,
  signal?: AbortSignal
) {
  signal?.throwIfAborted();
  const secret = randomBytes(30).toString("base64url");
  let reopen: Reopen | undefined;
  await check("empty", () => empty(d));
  await check("password", async () => {
    reopen = await workbench(d, signal, (p) => firstLogin(p, a, secret, codes.old, codes.setup, report));
  });
  guard(reopen);
  return reopen;
}
export async function permission(
  check: Check,
  d: Device,
  a: Author,
  reopen: Reopen,
  deniedBooks: string[],
  unchanged: (action: () => Promise<void>) => Promise<void>,
  report?: (stage: string) => void,
  signal?: AbortSignal
) {
  signal?.throwIfAborted();
  const b = a.book;
  await check("empty", () => empty(d));
  await check("grant", async () => {
    signal?.throwIfAborted();
    const cancelled = await request(d, b);
    await workbench(d, signal, async (page) => {
      await reopen(page);
      await share(page, b, cancelled, "cancel", report);
    });
    // 当前页面只能取消本次核对，不能当作服务端明确拒绝。
    signal?.throwIfAborted();
    await empty(d);
  });
  signal?.throwIfAborted();
  const pending = await request(d, b);
  await check("grant", () =>
    workbench(d, signal, async (page) => {
      await reopen(page);
      await share(page, b, pending, "approve", report);
    })
  );
  const read = () => {
    signal?.throwIfAborted();
    return readOnly(d, b, pending.session_id);
  };
  await check("reopen", async () => {
    await read();
  });
  await check("isolation", async () => {
    const basis = await read();
    await unchanged(() => checkIsolation(d, b, basis, deniedBooks));
    await read();
  });
}

// 两个测试身份均收回原授权。只在原站已完成最后一次只读比对之后创建额外作品。
export async function exerciseWorkbench(
  d: Device,
  author: Author,
  reopen: Reopen,
  last: boolean,
  report: (step: string) => void,
  wire: Steps & { signal: AbortSignal }
) {
  const { signal } = wire;
  report("end-grant");
  await workbench(d, signal, async (page) => {
    await reopen(page);
    await endCreation(page, author.book);
  });
  signal.throwIfAborted();
  report("check-revoked");
  await invoke(d, "context", { project_id: author.book.project }, "cli.grant_invalid");
  signal.throwIfAborted();
  await empty(d);
  wire.send("revoked");
  if (last) {
    const open = async <T>(act: (p: Page) => Promise<T>) =>
      workbench(d, signal, async (page) => {
        await reopen(page);
        return await act(page);
      });
    await editorRound(open, author, report, wire);
    signal.throwIfAborted();
    report("final-empty");
    await empty(d);
    wire.send("restored");
  }
  await wire.ack("recorded");
}
