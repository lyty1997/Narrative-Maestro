/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在真实回环工作台上仅改变末次登录核验，验到 HTTP/1 浏览器侧结束。
 */
import { setTimeout as delay } from "node:timers/promises";
import { it, expect } from "vitest";
import { WEB_ME, createUuidV7 } from "@narrative-maestro/shared";
import type { WebRoute } from "../../apps/api/src/cli/web-channel.ts";
import { withWorkbenchLink, loopbackFetch } from "../helpers/workbench-link.ts";

for (const kind of ["JSON", "SSE"]) {
  it.each(["成功", "立即拒绝", "延迟拒绝"] as const)(kind + " 末次核验 %s", async (mode) => {
    const owner = {
      instance: "a",
      account: "b",
      device: "c",
      tenant: "d",
      fingerprint: "e",
      generation: "f"
    };
    const sse = kind === "SSE";
    const method = sse ? "POST" : "GET";
    const path = sse ? "/api/v1/chapters/" + createUuidV7() + "/generate" : WEB_ME;
    const body = sse ? 'data: {"type":"done"}\n\n' : '{"data":{}}';
    let calls = 0;
    let checks = 0;
    let failed = false;
    const part: WebRoute = {
      method,
      path: "/web-api",
      stream: false,
      async *read(signal, exchange) {
        calls++;
        exchange?.protect?.(signal, async () => {
          if (++checks === 1 || mode === "成功") return;
          if (mode === "延迟拒绝") await delay(40);
          failed = true;
          throw Error("末次复核未通过");
        });
        exchange?.respond(200, { "content-type": sse ? "text/event-stream" : "application/json" });
        yield await Promise.resolve(Buffer.from(body));
      }
    };
    await withWorkbenchLink(
      [part],
      () => owner,
      async ({ site }) => {
        let received: string | undefined;
        let status: number | undefined;
        try {
          const response = await loopbackFetch(site)(path, {
            mode: "same-origin",
            redirect: "error",
            credentials: "omit",
            method,
            ...(sse && { body: "{}", headers: { "content-type": "application/json" } }),
            signal: AbortSignal.timeout(4000)
          });
          status = response.status;
          received = await response.text();
        } catch {
          received = undefined;
        }
        expect({ calls, checks, failed }).toEqual({ calls: 1, checks: 2, failed: mode !== "成功" });
        if (mode === "成功") expect({ status, received }).toEqual({ status: 200, received: body });
        else expect(status === 200 && received !== undefined).toBe(false);
      }
    );
  });
}
