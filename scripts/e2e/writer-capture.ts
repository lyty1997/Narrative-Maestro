/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：被动保留 Chrome 实收的生成流，区分终帧后的主动取消与真正未收到终帧。
 */

import assert from "node:assert/strict";
import type { Page, Request } from "playwright-core";

/** Writer 读到终帧后允许主动结束长连接。Chrome 此时不会发 requestfinished，
 * 也不再提供 response.body()。保留实际下载的字节，仍由同一个 SSE 校验器逐帧验证。 */
export async function captureWriter(
  page: Page,
  path: string,
  trigger: () => Promise<void>
): Promise<{ request: Request; bytes: Buffer }> {
  const url = new URL(path, page.url()).href;
  const cdp = await page.context().newCDPSession(page);
  let id: string | undefined;
  let prefix: Promise<Buffer | null> | undefined;
  const chunks: Buffer[] = [];
  let onEnd: (request: Request) => void = () => undefined;
  let invalid = false;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    await cdp.send("Network.enable");
    cdp.on("Network.responseReceived", (event) => {
      if (event.response.url !== url || event.response.mimeType !== "text/event-stream") return;
      if (id !== undefined) {
        invalid = true;
        return;
      }
      id = event.requestId;
      // 消息之间没有空窗。启动前的字节由 bufferedData 提供，之后的按接收顺序追加。
      prefix = cdp.send("Network.streamResourceContent", { requestId: id }).then(
        (result) => Buffer.from(result.bufferedData, "base64"),
        () => null
      );
    });
    cdp.on("Network.dataReceived", (event) => {
      if (event.requestId === id && event.data) chunks.push(Buffer.from(event.data, "base64"));
    });
    const settled = new Promise<Request>((resolve, reject) => {
      onEnd = (request) => {
        if (request.method() === "POST" && request.url() === url) resolve(request);
      };
      page.on("requestfinished", onEnd);
      page.on("requestfailed", onEnd);
      timeout = setTimeout(() => {
        reject(new Error("等待生成流结束或主动取消超时"));
      }, 30000);
    });
    const [request] = await Promise.all([settled, trigger()]);
    assert.ok(!invalid, "侦测到第二次章节生成响应");
    const response = await request.response();
    assert.ok(response?.status() === 200, "API 生成请求未返回 200");
    assert.match(response.headers()["content-type"] ?? "", /^text\/event-stream\b/iu, "Writer 应使用 SSE");
    const failure = request.failure();
    if (!failure) return { request, bytes: await response.body() };
    assert.equal(failure.errorText, "net::ERR_ABORTED", "生成请求意外失败");
    const first = await prefix;
    assert.ok(first, "取消后缺少可验证的实收字节");
    return { request, bytes: Buffer.concat([first, ...chunks]) };
  } finally {
    if (timeout !== undefined) clearTimeout(timeout);
    page.off("requestfailed", onEnd);
    page.off("requestfinished", onEnd);
    await cdp.detach();
  }
}
