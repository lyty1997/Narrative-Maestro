/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：用真实回环帧与隔离浏览器核对两份独立申请、返回修改和原登录撤回。
 */

import { join } from "node:path";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import {
  CliBoundGrantSchema,
  CliGrantRequestSchema,
  CliGrantSchema,
  CliPairPendingSchema,
  CliSessionStatusSchema,
  createUuidV7,
  type CliAssistant
} from "@narrative-maestro/shared";
import type { Page, Locator, Request, Response } from "playwright-core";
import { z } from "zod";
import { meta, readResult, type Action } from "../maestro/results.ts";
import { sendFrame } from "../maestro/transport.ts";
import { button } from "./chapter-fixture.ts";
import { createBook } from "./cli-author.ts";
import type { SampleBook } from "./cli-manuscript.ts";
import { historyDialog, rejectCatalog } from "./cli-catalog-check.ts";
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
    session_id,
    status: () => frame("status", {}, z.strictObject({ data: CliSessionStatusSchema, meta })),
    send: (cmd: Action) => {
      const { op, ...payload } = cmd;
      return readResult(cmd, 2, (schema) => frame(op, payload, schema));
    }
  };
}

export async function verifyRegistration(page: Page, source: SampleBook, title: string, shots: string) {
  const projectId = source.id;
  const first = await pending("antigravity");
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
  const guide = page.getByRole("dialog", { name: "设备与账号设置", exact: true });
  const width = String(page.viewportSize()?.width);
  const capture = async (label: string) => {
    assert.ok(await guide.evaluate((element) => element.scrollWidth <= element.clientWidth + 1));
    assert.equal(await guide.locator("input,textarea,form,a").count(), 0);
    await guide.screenshot({ path: join(shots, width + "-" + label + ".png"), animations: "disabled" });
  };
  await guide.getByRole("heading", { name: "连接新电脑" }).waitFor();
  // 隔离网页没有启用登记服务。只验证引导和禁止操作的状态。
  await guide.getByText("sudo ./maestro-writer pairing", { exact: true }).waitFor();
  assert.ok(await button(page, "连接新电脑").isDisabled());
  await capture("settings");
  await guide.getByText("移除电脑或收回分享", { exact: true }).click();
  await guide.getByText("sudo ./maestro-writer remove", { exact: true }).waitFor();
  await capture("computer");
  await page.keyboard.press("Escape");
  await guide.waitFor({ state: "hidden" });
  assert.ok(await settings.evaluate((element) => element === document.activeElement));
  console.log("写作机设置引导和作品分享已区分，网页不接收设备配置。", width);
  await rejectCatalog(page.request, first.code, [projectId], first.session_id);
  await historyDialog(page);
  await button(page, "关闭").click();

  // 被拒的旧请求不能消费申请。把两份申请分别批准给两本书，继续检查独立收回。
  const other = await createBook(source.post, title + " · 另册");
  await page.goto("/projects/" + other.id + "/inspiration");
  const secondary = await open(page);
  await secondary.getByLabel("作品分享码").fill(first.code);
  await secondary.getByLabel("想请助手做什么").fill("我只想分享这个问题。");
  assert.equal(await legacy.isChecked(), false);
  await preview("核对授权", 200);
  const assistant = secondary.getByText("外部助手 · Antigravity · 本机", { exact: true });
  await assistant.waitFor();
  const before = await first.status();
  assert.ok("data" in before && "state" in before.data && before.data.state === "pending");
  await button(page, "确认授权").click();
  await button(page, "收回授权").waitFor();
  await assistant.waitFor();
  await button(page, "关闭").click();
  await page.goto("/projects/" + projectId + "/chapters");
  const book = await open(page);
  const code = book.getByLabel("作品分享码");
  await code.fill(first.code);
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
  const accessible = await first.status();
  assert.ok(
    "data" in accessible &&
      "scope" in accessible.data &&
      accessible.data.scope === "project" &&
      accessible.data.project_id === other.id
  );
  await page.goto("/projects/" + other.id + "/inspiration");
  await open(page);
  await assistant.waitFor();
  await button(page, "收回授权").click();
  await button(page, "收回授权").waitFor({ state: "hidden" });
  await assistant.waitFor();
  await button(page, "关闭").click();
  assert.deepEqual(await first.status(), { error_code: "cli.grant_invalid" });
  console.log("旧书目申请已拒，两份单书授权分别核对设备与助手，已用码未降级，两份授权独立收回。");
}

// 只采集操作后的原书首屏，按授权编号核实，在已有旧记录时也不能错拿第一行。
export async function grantCheck(
  page: Page,
  url: string,
  trigger: () => Promise<void>,
  target: () => string | undefined
) {
  const [read] = await Promise.all([
    page.waitForRequest(
      (r) => target() !== undefined && r.method() === "GET" && r.url().split("?")[0] === url
    ),
    trigger()
  ]);
  assert.equal(read.headers()["x-maestro-version"], "3");
  const response = await read.response();
  assert.ok(response?.status() === 200);
  const { data, meta } = z
    .object({
      data: z.array(CliBoundGrantSchema),
      meta: z.object({ active_grant_id: z.uuid().nullable() })
    })
    .parse(await response.json());
  const id = target();
  const rows = data.filter((row) => row.grant_id === id);
  const [row] = rows;
  assert.ok(row && rows.length === 1);
  assert.equal(meta.active_grant_id, row.state === "active" ? row.grant_id : null);
  assert.equal(data.filter((item) => item.state === "active").length, row.state === "active" ? 1 : 0);
  return row;
}

// 只在测试浏览器丢弃一份已经提交的回执。先等待原书的只读核对，再由本人显式查原操作。
export async function missFirstGrant(
  page: Page,
  url: string,
  confirm: Locator,
  failure: "failed" | "connectionclosed"
) {
  const created = z.object({ data: CliGrantSchema });
  function identity(request: Request) {
    const key = request.headers()["idempotency-key"];
    const body = request.postData();
    assert.ok(request.method() === "POST" && request.url() === url && key && body);
    // 仅在内存比较摘要，不能把分享码、原问题或授权头写进失败报告。
    return createHash("sha256").update(key).update("\n").update(body).digest("hex");
  }
  let original: { operation: string; id: string; project: string } | undefined;
  await page.route(
    url,
    async (route) => {
      const request = route.request();
      assert.equal(CliGrantRequestSchema.parse(request.postDataJSON()).expected_grant_id, null);
      const response = await route.fetch();
      try {
        assert.equal(response.status(), 201);
        const { data } = created.parse(await response.json());
        original = { operation: identity(request), id: data.grant_id, project: data.project_id };
      } finally {
        await response.dispose();
      }
      await route.abort(failure);
    },
    { times: 1 }
  );
  const row = await grantCheck(
    page,
    url,
    () => confirm.click(),
    () => original?.id
  );
  assert.ok(original);
  const { id, project, operation } = original;
  assert.ok(row.state === "active" && row.grant_id === id && row.project_id === project);
  return {
    id,
    binding: row.binding,
    async verifyRetry(dialog: Locator, recipient: string) {
      // Director 也会读同一个地址。须确认原弹窗已显示核实结果，并在该窗口恢复原操作。
      const notice = dialog
        .getByRole("alert")
        .filter({ hasText: "还不能确定授权是否已更新" })
        .filter({ hasText: "当前授权给" + recipient + "。" })
        .filter({ hasText: "按原申请核对结果" });
      await notice.waitFor();
      await confirm.and(dialog.getByRole("button", { disabled: false })).waitFor();
      assert.ok(await notice.isVisible(), "原窗口恢复确认时应仍显示核实后的授权对象");
    },
    async verifyReplay(response: Response) {
      assert.equal(response.status(), 201);
      assert.ok(identity(response.request()) === operation, "必须以原键和原请求核对未知授权");
      assert.equal(created.parse(await response.json()).data.grant_id, id);
    }
  };
}
