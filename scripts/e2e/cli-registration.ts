/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：用真实回环帧与隔离浏览器核对两份独立申请、返回修改和原登录撤回。
 */

import { join } from "node:path";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import {
  CliPairPendingSchema,
  CliSessionStatusSchema,
  createUuidV7,
  type CliAssistant
} from "@narrative-maestro/shared";
import type { Page } from "playwright-core";
import { z } from "zod";
import { meta, readResult, type Action } from "../maestro/results.ts";
import { sendFrame } from "../maestro/transport.ts";
import { button } from "./chapter-fixture.ts";
import { api, open } from "./cli-browser.ts";

export async function pending(assistant: CliAssistant) {
  const key = randomBytes(32);
  const pair_code = createHash("sha256").update("nm-pair-v2", "ascii").update(key).digest("base64url");
  const session_id = createUuidV7();
  const frame = <T>(op: string, payload: object, schema: z.ZodType<T>) =>
    sendFrame(
      {
        body: JSON.stringify({ v: 2, session_id, proof: key.toString("base64url"), op, payload }),
        port: Number(new URL(api).port),
        signal: AbortSignal.timeout(15000),
        success: ["pair.begin", "director.chat", "director.reply", "submit"].includes(op) ? 201 : 200,
        limit: 65536
      },
      schema
    );
  const result = await frame(
    "pair.begin",
    { assistant, entry_id: createUuidV7(), mode: "foreground", pair_code },
    z.strictObject({ data: CliPairPendingSchema, meta })
  );
  assert.ok(
    "data" in result && result.data.session_id === session_id && result.data.pair_code === pair_code,
    "登记失败"
  );
  return {
    code: pair_code,
    status: () => frame("status", {}, z.strictObject({ data: CliSessionStatusSchema, meta })),
    send: (cmd: Action) => {
      const { op, ...payload } = cmd;
      return readResult(cmd, 2, (schema) => frame(op, payload, schema));
    }
  };
}

export async function verifyRegistration(page: Page, projectId: string, title: string, shots: string) {
  const catalog = await pending("antigravity");
  const project = await pending("codex");
  const path = "/api/v1/cli-pair-previews";
  const legacy = page.getByRole("checkbox", { name: "使用旧版本机前台", exact: true });
  const preview = async (label: string, expected: number) => {
    const [response] = await Promise.all([
      page.waitForResponse((r) => new URL(r.url()).pathname === path),
      button(page, label).click()
    ]);
    assert.equal(response.status(), expected);
    assert.equal(response.headers()["cache-control"], "no-store");
    const req = response.request();
    assert.equal(req.headers()["idempotency-key"], undefined);
    assert.deepEqual(Object.keys(z.record(z.string(), z.unknown()).parse(req.postDataJSON())), ["pair_code"]);
  };
  await page.goto("/projects");
  const settings = button(page, "设置");
  await settings.click();
  const guide = page.getByRole("dialog", { name: "外部助手", exact: true });
  const width = String(page.viewportSize()?.width);
  const capture = async (label: string) => {
    assert.ok(await guide.evaluate((element) => element.scrollWidth <= element.clientWidth + 1));
    assert.equal(await guide.locator("input,textarea,form,a").count(), 0);
    await guide.screenshot({ path: join(shots, width + "-" + label + ".png"), animations: "disabled" });
  };
  await guide.getByText("已连接的电脑", { exact: true }).waitFor();
  await guide.getByText("正在分享的作品", { exact: true }).waitFor();
  await guide.getByText(/选 5「移除电脑」/u).waitFor();
  await capture("settings");
  await button(page, "添加电脑").click();
  await guide.getByText("sudo ./maestro-writer prepare", { exact: true }).waitFor();
  await guide.getByText("sudo ./maestro-writer approve", { exact: true }).waitFor();
  await guide.getByText("回到申请电脑测试", { exact: true }).waitFor();
  await capture("computer");
  await button(page, "返回设置").click();
  await button(page, "添加电脑").waitFor();
  await page.keyboard.press("Escape");
  await guide.waitFor({ state: "hidden" });
  assert.ok(await settings.evaluate((element) => element === document.activeElement));
  console.log("写作机设置引导和作品分享已区分，网页不接收设备配置。", width);
  await button(page, "允许查找书名").click();
  const shelf = page.getByRole("dialog", { name: "允许查找书名" });
  const add = button(page, "新增书目许可");
  const entry = shelf.getByLabel("作品分享码");
  await entry.or(add).first().waitFor();
  if (await add.isVisible()) await add.click();
  await entry.fill(catalog.code);
  await shelf.getByRole("checkbox", { name: title, exact: true }).check();
  assert.equal(await legacy.isChecked(), false);
  await preview("核对书目", 200);
  const catalogName = shelf.getByText("外部助手 · Antigravity · 本机", { exact: true });
  await catalogName.waitFor();
  const before = await catalog.status();
  assert.ok("data" in before && "state" in before.data && before.data.state === "pending");
  await button(page, "确认允许查找").click();
  const current = shelf.getByRole("article").filter({ has: page.getByText(title, { exact: true }) });
  const listed = current.getByText("外部助手 · Antigravity · 本机", { exact: true });
  const remove = current.getByRole("button", { name: "收回书目许可", exact: true });
  await remove.waitFor();
  await listed.waitFor();
  await button(page, "关闭").click();

  await page.goto("/projects/" + projectId + "/chapters");
  const book = await open(page);
  const code = book.getByLabel("作品分享码");
  await code.fill(catalog.code);
  await book.getByLabel("想请助手做什么").fill("我只想分享这个问题。");
  await preview("核对授权", 401);
  await book.getByRole("alert").waitFor();
  assert.equal(await button(page, "确认授权").count(), 0);
  await legacy.check();
  await code.fill(project.code);
  assert.equal(await legacy.isChecked(), false);
  await preview("核对授权", 200);
  const name = book.getByText("外部助手 · Codex · 本机", { exact: true });
  await name.waitFor();
  await book.getByText(/另一台设备及其助手服务/u).waitFor();
  await button(page, "返回修改").click();
  const retained = await project.status();
  assert.ok("data" in retained && "state" in retained.data && retained.data.state === "pending");
  assert.ok((await code.inputValue()) === project.code);
  await preview("核对授权", 200);
  await name.waitFor();
  assert.ok(await book.evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
  await button(page, "确认授权").click();
  await button(page, "收回授权").waitFor();
  await name.waitFor();
  const active = await project.status();
  assert.ok(
    "data" in active &&
      "scope" in active.data &&
      active.data.scope === "project" &&
      active.data.project_id === projectId
  );
  await button(page, "收回授权").click();
  await button(page, "收回授权").waitFor({ state: "hidden" });
  await name.waitFor();
  await button(page, "关闭").click();
  assert.deepEqual(await project.status(), { error_code: "cli.grant_invalid" });
  const accessible = await catalog.status();
  assert.ok("data" in accessible && "scope" in accessible.data && accessible.data.scope === "catalog");
  await page.goto("/projects");
  await button(page, "允许查找书名").click();
  await remove.click();
  await remove.waitFor({ state: "hidden" });
  await listed.waitFor();
  await button(page, "关闭").click();
  assert.deepEqual(await catalog.status(), { error_code: "cli.grant_invalid" });
  console.log("新版书目和单书已分别核对设备与助手，已用码未降级，两份授权独立收回。");
}
