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
import { endCreation, firstLogin, relogin, share, type Author } from "./pages.ts";
import { writeChapter, checkRestored } from "./creative.ts";

async function workbench(d: Device, act: (page: Page) => Promise<void>) {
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
    const ready = await Promise.race([once(lines, "line", { signal: AbortSignal.timeout(30000) }), closed]);
    const url: unknown = ready?.[0];
    guard(typeof url === "string" && /^http:\/\/nm-[a-f0-9]{32}\.localhost:\d{1,5}$/u.test(url));
    const browser = await chromium.launch({ channel: "msedge", chromiumSandbox: true });
    try {
      const context = await browser.newContext({ acceptDownloads: false });
      try {
        const page = await context.newPage();
        page.setDefaultTimeout(15000);
        await page.goto(url + "/projects");
        guard(new URL(page.url()).origin === url);
        await act(page);
      } finally {
        await context.close();
      }
    } finally {
      await browser.close();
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
  report?: (stage: string) => void
) {
  const secret = randomBytes(30).toString("base64url");
  await check("empty", () => empty(d));
  await check("password", () =>
    workbench(d, (p) => firstLogin(p, a, secret, codes.old, codes.setup, report))
  );
  return secret;
}
export async function permission(
  check: Check,
  d: Device,
  a: Author,
  password: string,
  deniedBooks: string[],
  unchanged: (action: () => Promise<void>) => Promise<void>,
  report?: (stage: string) => void
) {
  const b = a.book;
  await check("empty", () => empty(d));
  await check("grant", async () => {
    const cancelled = await request(d, b);
    await workbench(d, async (page) => {
      await relogin(page, a, password);
      await share(page, b, cancelled, "cancel", report);
    });
    // 当前页面只能取消本次核对，不能当作服务端明确拒绝。
    await empty(d);
  });
  const pending = await request(d, b);
  await check("grant", () =>
    workbench(d, async (page) => {
      await relogin(page, a, password);
      await share(page, b, pending, "approve", report);
    })
  );
  const read = () => readOnly(d, b, pending.session_id);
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
  password: string,
  last: boolean,
  report: (step: string) => void
) {
  report("end-grant");
  await workbench(d, async (page) => {
    await relogin(page, author, password);
    await endCreation(page, author.book);
  });
  report("check-revoked");
  await invoke(d, "context", { project_id: author.book.project }, "cli.grant_invalid");
  await empty(d);
  if (!last) return;
  const open = async (act: (p: Page) => Promise<void>) =>
    workbench(d, async (page) => {
      await relogin(page, author, password);
      await act(page);
    });
  let result: Awaited<ReturnType<typeof writeChapter>> | undefined;
  await open(async (page) => {
    result = await writeChapter(page, author, report);
  });
  const saved = result;
  guard(saved);
  report("restore-reopen");
  await open((page) => checkRestored(page, saved, report));
  report("final-empty");
  await empty(d);
}
