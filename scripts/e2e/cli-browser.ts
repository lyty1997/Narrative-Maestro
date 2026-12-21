/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：隔离样书验收使用两个登录环境，按桌面和手机尺寸启动和关闭浏览器。
 */

import { tmpdir } from "node:os";
import { chromium, type Page, type BrowserContext, type Locator } from "playwright-core";
import { z } from "zod";
import { chapterEnvironment, button } from "./chapter-fixture.ts";

export const env = chapterEnvironment(process.env);
export const api = z
  .string()
  .regex(/^http:\/\/127\.0\.0\.1:\d+$/u)
  .parse(process.env["NM_RUNTIME_API_URL"]);
export const peerApi = z
  .string()
  .regex(/^http:\/\/127\.0\.0\.1:\d+$/u)
  .parse(process.env["NM_PEER_API"]);
export async function open(page: Page): Promise<Locator> {
  await button(page, "外部助手").click();
  const dialog = page.getByRole("dialog", { name: "外部助手" });
  await dialog.waitFor();
  return dialog;
}
export async function checkBrowsers(
  check: (context: BrowserContext, peer: BrowserContext, width: number) => Promise<void>,
  widths: readonly number[] = [1440, 390],
  touch = false
): Promise<void> {
  const browser = await chromium.launch({
    ...(env.chrome ? { executablePath: env.chrome } : { channel: "chrome" }),
    headless: true,
    args: ["--disable-background-networking"],
    env: { HOME: process.env["HOME"] ?? tmpdir(), PATH: process.env["PATH"] ?? "" }
  });
  try {
    for (const width of widths) {
      const context = await browser.newContext({
        baseURL: env.web,
        hasTouch: touch,
        locale: "zh-CN",
        viewport: { width, height: width === 390 ? 844 : 960 }
      });
      context.setDefaultTimeout(20000);
      const peer = await browser.newContext({
        baseURL: peerApi,
        locale: "zh-CN",
        viewport: { width, height: width === 390 ? 844 : 960 }
      });
      try {
        await check(context, peer, width);
      } finally {
        await peer.close();
        await context.close();
      }
    }
  } finally {
    await browser.close();
  }
}
