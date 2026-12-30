/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：让真实浏览器生成 Origin 与 Referer，核对生产 Worker 和回环入口的读写契约。
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { text } from "node:stream/consumers";
import { chromium, firefox, type Browser } from "playwright-core";
import { createUuidV7, WEB_CSRF, WEB_LOGIN, WEB_LOGOUT, WEB_REF } from "@narrative-maestro/shared";
import { listenWorkbench } from "../native/web-listener.ts";

const worker = new URL("../../apps/web/public/maestro-worker.js", import.meta.url);
const policy = new URL("../../packages/shared/src/workbench-policy.mjs", import.meta.url);
const draft = "/api/v1/chapters/" + createUuidV7() + "/draft";
const tasks = [
  { method: "POST", path: WEB_LOGIN, body: JSON.stringify({ fixture: "sign-in" }) },
  { method: "GET", path: draft },
  { method: "PATCH", path: draft, body: JSON.stringify({ text: "合成样稿" }) },
  { method: "POST", path: WEB_LOGOUT, logoutEpoch: createUuidV7() }
];

async function verify(browser: Browser) {
  const seen: string[] = [];
  const invalid: string[] = [];
  const site = await listenWorkbench(async (request, response, { origin }) => {
    const url = request.url;
    if (url === "/test?book=synthetic") {
      response.writeHead(200, { "Content-Type": "text/html" }).end("<!doctype html><title>Test</title>");
      return;
    }
    if (url === "/maestro-worker.js" || url === "/packages/shared/src/workbench-policy.mjs") {
      response
        .writeHead(200, { "Content-Type": "text/javascript" })
        .end(await readFile(url === "/maestro-worker.js" ? worker : policy));
      return;
    }
    if (url !== WEB_LOGIN && url !== WEB_CSRF && url !== draft && url !== WEB_LOGOUT) {
      response.writeHead(404).end();
      return;
    }

    // 入口先校验精确 Origin。这里仅替代业务响应，不改浏览器头部或回环来源策略。
    const read = request.method === "GET";
    const method = request.method ?? "";
    if (request.headers.referer !== (read ? undefined : origin + "/")) invalid.push(method + " Referer");
    if (!read && request.headers.origin !== origin) invalid.push(method + " Origin");
    if (request.headers.cookie !== undefined) invalid.push(method + " Cookie");
    const payload = tasks.find((job) => job.method === method && job.path === url)?.body;
    if ((await text(request)) !== (payload ?? "")) invalid.push(method + " body");
    if (payload && request.headers["content-type"] !== "application/json")
      invalid.push(method + " Content-Type");
    seen.push(method + " " + url);
    const data =
      url === WEB_CSRF
        ? { csrf_token: "fixture" }
        : url === WEB_LOGIN
          ? { user_id: createUuidV7() }
          : { ok: true };
    if (url === WEB_CSRF && !request.headers[WEB_REF.toLowerCase()]) response.setHeader(WEB_REF, "anon");
    if (url === WEB_LOGIN) response.setHeader(WEB_REF, "active");
    response.writeHead(200, { "Content-Type": "application/json" }).end(
      JSON.stringify({
        data,
        meta: { request_id: createUuidV7(), trace_id: createUuidV7() }
      })
    );
  });
  try {
    const page = await browser.newPage();
    const response = await page.goto(site.origin + "/test?book=synthetic#draft");
    assert.equal(response?.headers()["referrer-policy"], "no-referrer");
    const result = await page.evaluate(async (jobs) => {
      const worker = new SharedWorker("/maestro-worker.js", { name: "maestro", type: "module" });
      const statuses: number[] = [];
      try {
        for (const job of jobs) {
          const { port1, port2 } = new MessageChannel();
          const status = await new Promise<number>((resolve, reject) => {
            const timeout = setTimeout(() => {
              reject(Error("工作台请求超时"));
            }, 10000);
            port1.onmessage = (event: MessageEvent<{ status: number } | null>) => {
              clearTimeout(timeout);
              port1.close();
              resolve(event.data?.status ?? 0);
            };
            worker.port.postMessage({ ...job, headers: {} }, [port2]);
          });
          statuses.push(status);
          if (status !== 200) break;
        }
      } finally {
        worker.port.close();
      }
      return statuses;
    }, tasks);
    assert.deepEqual(invalid, []);
    assert.deepEqual(result, [200, 200, 200, 200]);
    assert.deepEqual(seen, [
      "GET " + WEB_CSRF,
      "POST " + WEB_LOGIN,
      "GET " + draft,
      "GET " + WEB_CSRF,
      "PATCH " + draft,
      "POST " + WEB_LOGOUT
    ]);
  } finally {
    await site.close();
  }
}

for (const engine of [chromium, firefox]) {
  const browser = await engine.launch(engine === chromium ? { channel: "chrome" } : {});
  try {
    console.log(engine.name(), browser.version());
    await verify(browser);
    console.log("工作台来源检查通过");
  } finally {
    await browser.close();
  }
}
