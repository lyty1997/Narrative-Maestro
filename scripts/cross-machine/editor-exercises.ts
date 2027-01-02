/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在真实工作台核对空章、暂停后手写、生成争锁和只关闭预览的恢复路径。
 */
import type { Page } from "playwright-core";
import { button } from "./pages.ts";
import { guard } from "./lab.ts";
import type { Wire } from "./live-link.ts";

type Mark = (step: string) => void;
export type Steps = Pick<Wire, "ack" | "send">;

// 工作台引用只活在共享 Worker。留一页维持本次登录，另开一页强制重读服务器状态。
export async function freshTab(page: Page, verify: (p: Page) => Promise<void>) {
  const tab = await page.context().newPage();
  try {
    tab.setDefaultTimeout(20000);
    await tab.goto(page.url());
    guard(tab.url() === page.url());
    await verify(tab);
  } finally {
    await tab.close();
  }
}

const draft = (page: Page) => page.getByRole("region", { name: "作者编辑" });
async function source(page: Page, entry: string) {
  await button(page, entry).click();
  const raw = draft(page).getByRole("textbox", { name: "正文与格式标记" });
  const trust = button(page, "允许检查本机副本");
  const toggle = button(page, "显示格式标记");
  await trust.or(toggle).or(raw).first().waitFor();
  if (await trust.isVisible()) await trust.click();
  await toggle.or(raw).first().waitFor();
  if (await toggle.isVisible()) await toggle.click();
  await raw.waitFor();
  return raw;
}

export async function handwrite(page: Page, paused: boolean, report: Mark) {
  report(paused ? "paused-write" : "empty-write");
  const entry = paused ? "核实后手写" : "开始写作";
  const text = paused ? "信封里的灯塔没有亮灯。" : "潮水先带来了一封没有邮票的信。";
  const field = await source(page, entry);
  guard((await field.inputValue()) === "");
  await field.fill(text);
  await draft(page)
    .getByText(/草稿已保存到作品/u)
    .waitFor();
  guard((await field.inputValue()) === text && (await button(page, "保存版本").count()) === 0);
  await button(page, "退出编辑").click();
  await button(page, "保留草稿稍后再编").click();
  const resume = paused ? entry : "继续编辑";
  await button(page, resume).waitFor();
  report(paused ? "paused-read" : "empty-read");
  await freshTab(page, async (tab) => {
    const read = await source(tab, resume);
    guard((await read.inputValue()) === text);
    await button(tab, "丢弃").click();
    await button(tab, "确认丢弃").click();
    await tab.getByText(/已丢弃草稿/u).waitFor();
  });
}

export async function conflict(page: Page, wire: Steps, report: Mark) {
  report("writer-lock");
  const generate = button(page, "生成章节");
  await generate.waitFor();
  wire.send("lock");
  await wire.ack("locked");
  await generate.click();
  await page.getByRole("alert").filter({ hasText: "章节正在生成中，暂时不能重复开始。" }).waitFor();
  await button(page, "刷新章节").waitFor();
  wire.send("rejected");
  await wire.ack("released");
}

export async function preview(page: Page, closing: (() => void) | undefined, wire: Steps, report: Mark) {
  const pause = !closing;
  const generate = button(page, pause ? "生成章节" : "重新生成");
  await generate.waitFor();
  report(pause ? "writer-pause" : "writer-stream");
  wire.send(pause ? "pause" : "interrupt");
  await wire.ack("held");
  await generate.click();
  const pending = page.getByRole("region", { name: "生成预览", exact: true });
  await pending.waitFor({ timeout: 12000 });
  guard((await pending.textContent())?.trim());
  if (pause) {
    // 不让浏览器、SSH 网关的退出时间占用数据库锁。写作机还须验证流式状态和取消终态。
    wire.send("preview");
    return;
  }
  report("writer-reconcile");
  const stop = button(page, "关闭预览");
  closing();
  await stop.click();
  await stop.waitFor({ state: "hidden" });
  wire.send("interrupted");
  await wire.ack("reconcile");
}
