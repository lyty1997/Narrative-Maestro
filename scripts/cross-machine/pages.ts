/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：通过独立的原站与工作台页面执行首次发码、设密、退出重登和精确单章只读批准。
 */
import type { Locator, Page } from "playwright-core";
import { z } from "zod";
import { guard } from "./lab.ts";
import { loginBudget } from "./login-budget.ts";
import type { Book } from "./client.ts";

export const button = (scope: Page | Locator, name: string) =>
  scope.getByRole("button", { name, exact: true });
export interface Author {
  email: string;
  workspace: string;
  book: Book;
}
type Progress = (step: string) => void;
interface OriginLogin {
  readonly activation: string;
  readonly password: string;
}
export async function originSetup(
  page: Page,
  origin: string,
  author: Author,
  login: OriginLogin,
  report?: Progress
) {
  guard(origin === "http://localhost:13480");
  report?.("activate");
  await page.goto(origin + "/projects");
  await button(page, "激活已有账号").click();
  guard(new URL(page.url()).origin === origin);
  await page.getByLabel("邮箱", { exact: true }).fill(author.email);
  await page.getByLabel("原站激活码", { exact: true }).fill(login.activation);
  await page.getByLabel("设置原站密码", { exact: false }).fill(login.password);
  await confirmPost(
    page,
    origin + "/api/auth/origin-activate",
    button(page, "激活已有账号"),
    "activate",
    report
  );
  await confirmBook(page, author.book);
  report?.("logout");
  await confirmPost(page, origin + "/api/auth/logout", button(page, "退出登录"), "logout", report);
  await page.getByRole("heading", { name: "登录写作机", exact: true }).waitFor();
  guard(new URL(page.url()).origin === origin);
  await page.getByLabel("邮箱", { exact: true }).fill(author.email);
  await page.getByLabel("原站密码", { exact: true }).fill(login.password);
  await confirmPost(page, origin + "/api/auth/origin-login", button(page, "登录"), "login", report);
  report?.("book");
  await confirmBook(page, author.book);
  report?.("settings");
  await button(page, "设置").click();
  await button(page, "账号管理").click();
  const panel = page.getByRole("region", { name: "首次设置密码" });
  await panel.getByText(author.email, { exact: true }).waitFor();
  await panel.getByText(author.workspace, { exact: true }).waitFor();
  async function issue(name: string) {
    const stage = name === "重新生成" ? "reissue" : "issue";
    report?.(stage);
    await button(panel, name).click();
    await confirmPost(
      page,
      origin + "/api/v1/account/author-setup",
      button(panel, "确认生成"),
      stage,
      report
    );
    const code = await panel.locator("code").innerText();
    guard(/^[A-Za-z0-9_-]{22}$/u.test(code));
    await button(panel, "已完成，隐藏设置码").click();
    return code;
  }
  const old = await issue("生成一次性设置码");
  const setup = await issue("重新生成");
  guard(old !== setup);
  return { old, setup };
}
// 只记录固定阶段名和 HTTP 状态，不读取含码的响应正文。发码仍由真实页面完成。
async function confirmPost(page: Page, url: string, submit: Locator, stage: string, report?: Progress) {
  const [response] = await Promise.all([
    page.waitForResponse((r) => r.url() === url && r.request().method() === "POST"),
    submit.click()
  ]);
  report?.(stage + "-http-" + String(response.status()));
  guard(response.ok());
}
export async function originCodes(
  page: Page,
  origin: string,
  author: Author,
  login: OriginLogin,
  writer: string,
  report?: Progress
) {
  const { old, setup } = await originSetup(page, origin, author, login, report);
  report?.("registrar-status");
  guard(new URL(page.url()).origin === origin);
  await button(page, "设备连接").click();
  // PairPanel 仅在 ready 时渲染地址，选项来自当前服务返回的 hosts。
  const address = page.getByRole("combobox", { name: "写作机地址", exact: true });
  // 初次加载期间也显示“刷新”，不能据此判断请求已完成。
  await address.waitFor();
  report?.("registrar-options");
  const options = await address
    .locator("option")
    .evaluateAll((rows) =>
      rows.map((row) => (row instanceof HTMLOptionElement ? [row.value, row.label] : []))
    );
  guard(options.length > 0);
  report?.("registrar-target");
  guard(options.filter(([value, label]) => value === writer && label === writer).length === 1);
  report?.("registrar-select");
  const selected = await address.selectOption({ value: writer });
  report?.("registrar-readback");
  guard(selected.length === 1 && selected[0] === writer);
  guard((await address.inputValue()) === writer);
  report?.("pair-open");
  await confirmPost(
    page,
    origin + "/api/v1/cli-device-pairing",
    button(page, "连接新电脑"),
    "pair-open",
    report
  );
  const pattern = /^[A-Z2-9]{4}-[A-Z2-9]{4}$/u;
  const pairing = z
    .string()
    .regex(pattern)
    .parse(await page.locator("strong").filter({ hasText: pattern }).innerText());
  return { pairing, old, setup };
}

const link = (p: Page, b: Book) => p.getByRole("link", { name: "打开作品：" + b.title, exact: true });
async function confirmBook(page: Page, b: Book) {
  const item = link(page, b);
  await item.waitFor();
  guard((await item.getAttribute("href"))?.split("/").includes(b.project));
}
async function credentials(page: Page, email: string, password: string, code?: string) {
  await page.locator("input[name=email]").fill(email);
  await page.locator("input[name=password]").fill(password);
  if (code) {
    await page.locator("input[name=code]").fill(code);
    await page.locator("input[name=confirm]").fill(password);
  }
  await button(page, code ? "设置密码并进入工作台" : "登录").click();
}
export async function firstLogin(
  page: Page,
  author: Author,
  password: string,
  old: string,
  setup: string,
  report?: Progress
) {
  const attempt = loginBudget();
  report?.("setup-form");
  await button(page, "首次登录，设置密码").click();
  report?.("old-code");
  await attempt(async () => {
    await credentials(page, author.email, password, old);
    await page.getByRole("alert").filter({ hasText: "登录未完成。请核对邮箱、密码或设置码。" }).waitFor();
  });
  // 登录过渡页会卸载表单。失败后重新挂载时默认显示普通登录。
  report?.("setup-return");
  if (!(await page.locator("input[name=code]").isVisible())) await button(page, "首次登录，设置密码").click();
  await page.locator("input[name=confirm]").waitFor();
  report?.("setup-submit");
  await attempt(async () => {
    await credentials(page, author.email, password, setup);
    report?.("first-book");
    await confirmBook(page, author.book);
  });
  report?.("logout");
  await button(page, "退出登录").click();
  await button(page, "首次登录，设置密码").waitFor();
  report?.("relogin");
  const reopen = (next: Page) =>
    attempt(async () => {
      // 只在新的登录页判断本次失败。首次设密提交期间，旧码的提示可能仍在等待卸载。
      const error = next.getByRole("alert").filter({ hasText: "登录未完成" });
      await error.waitFor({ state: "hidden" });
      await credentials(next, author.email, password);
      await link(next, author.book).or(error).first().waitFor();
      guard(!(await error.isVisible()));
      await confirmBook(next, author.book);
    });
  await reopen(page);
  return reopen;
}
export type Reopen = Awaited<ReturnType<typeof firstLogin>>;

export async function endCreation(page: Page, b: Book) {
  await confirmBook(page, b);
  await link(page, b).click();
  await button(page, "外部助手").click();
  const dialog = page.getByRole("dialog", { name: "外部助手" });
  await dialog.getByRole("heading", { name: b.title, exact: true }).waitFor();
  const active = dialog
    .getByRole("article")
    .filter({ has: page.getByRole("heading", { name: /^已授权 · /u }) });
  await button(active, "结束本次创作").click();
  await dialog.getByRole("heading", { name: /^已收回 · /u }).waitFor();
}

export async function share(
  page: Page,
  b: Book,
  pending: { pair_code: string; session_id: string },
  decision: "cancel" | "approve",
  report?: Progress
) {
  report?.(decision + "-book");
  await confirmBook(page, b);
  await link(page, b).click();
  await button(page, "外部助手").click();
  const dialog = page.getByRole("dialog", { name: "外部助手" });
  // 本轮两次打开均预期无历史。若出现已有授权列表，不点击交接或尝试覆盖。
  report?.(decision + "-editor");
  await dialog.getByRole("heading", { name: b.title, exact: true }).waitFor();
  await dialog.getByPlaceholder("粘贴外部助手提供的作品分享码").fill(pending.pair_code);
  report?.(decision + "-materials");
  await dialog.getByLabel("想请助手做什么").fill("只读核对本章工作稿版本和线索");
  await dialog.getByLabel("目标章节").selectOption(b.chapter);
  await dialog.locator("summary").filter({ hasText: "允许阅读的材料" }).click();
  await dialog.getByRole("checkbox", { name: /工作稿/u }).check();
  guard((await dialog.locator("input[type=checkbox]:checked").count()) === 1);
  report?.(decision + "-preview");
  await button(dialog, "核对授权").click();
  await dialog.getByText("申请尾号 " + pending.session_id.slice(-6), { exact: false }).waitFor();
  await dialog.getByText("仅供阅读。助手不能在书中回复或交稿。", { exact: true }).waitFor();
  report?.(decision + "-decision");
  if (decision === "cancel") {
    await button(dialog, "取消").click();
    await dialog.waitFor({ state: "hidden" });
    return;
  }
  await button(dialog, "确认授权").click();
  await dialog.getByText(/^已授权 · /u).waitFor();
}
