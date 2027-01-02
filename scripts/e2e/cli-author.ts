/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：隔离环境通过正常作者登录及 CSRF 流程新建空白样书，封装验证请求。
 */

import assert from "node:assert/strict";
import { createUuidV7, ProjectResourceSchema, type OperationType } from "@narrative-maestro/shared";
import { button } from "./chapter-fixture.ts";
import type { APIRequestContext, Page } from "playwright-core";
import { z } from "zod";
import { env, peerApi } from "./cli-browser.ts";

export async function login(request: APIRequestContext, peer = false) {
  const data = peer
    ? {
        email: env.credentials.email.replace("chapters-", "other-"),
        password: z.uuid().parse(process.env["NM_PEER_PASSWORD"])
      }
    : env.credentials;
  const res = await request.post((peer ? peerApi : "") + "/api/auth/dev-login", { data, maxRedirects: 0 });
  assert.ok(res.ok(), "隔离登录失败");
}
export async function author(request: APIRequestContext, title: string, peer = false) {
  if (!peer) {
    const marker = await request.get("/nm-runtime-owner.txt", { maxRedirects: 0 });
    assert.ok(marker.ok() && (await marker.text()) === env.marker, "运行时归属校验失败");
  }
  await login(request, peer);
  const {
    data: { csrf_token }
  } = z
    .object({ data: z.object({ csrf_token: z.string().min(1) }) })
    .parse(await (await request.get("/api/auth/csrf")).json());
  const headers = { "X-CSRF-Token": csrf_token };
  async function post(path: string, operation: OperationType, body: object): Promise<unknown> {
    const response = await request.post(path, {
      headers: { ...headers, "Idempotency-Key": operation + ":" + createUuidV7() },
      data: body,
      maxRedirects: 0
    });
    assert.ok(response.ok(), operation + " HTTP " + String(response.status()));
    return z.object({ data: z.unknown() }).parse(await response.json()).data;
  }
  const project = await createBook(post, title);
  const path = "/api/v1/projects/" + project.id;
  return { project, path, post, headers };
}

export function createBook(
  post: (path: string, operation: OperationType, body: object) => Promise<unknown>,
  title: string
) {
  return post("/api/v1/projects", "project.create", {
    title,
    template_id: "xuanhuan",
    guidance_level: "balanced",
    auto_advance: true
  }).then((value) => ProjectResourceSchema.parse(value));
}

export async function signOut(page: Page) {
  const logout = page.waitForResponse((r) => new URL(r.url()).pathname === "/api/auth/logout");
  await button(page, "退出登录").click();
  assert.ok((await logout).ok());
  await page.getByLabel("邮箱").waitFor();
}
export async function reenter(page: Page) {
  await signOut(page);
  await page.getByLabel("邮箱").fill(env.credentials.email);
  await page
    .getByLabel("密码")
    .fill(env.credentials.password)
    .catch(() => {
      throw new Error("未能登录临时作者");
    });
  const me = page.waitForResponse((r) => r.ok() && new URL(r.url()).pathname === "/api/v1/auth/me");
  await button(page, "登录").click();
  await me;
  await page.getByRole("form", { name: "创建作品" }).waitFor();
}
