/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：P01 仅本机合成对照，验证默认浏览器与自动化浏览器使用同一份样例。
 */
import { randomBytes } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import { page, app, worker } from "./assets.ts";
import type { Source } from "./channel.ts";

export function synthetic(): Source {
  const sessions = new Map<string, string>();
  return async function* ({ id, port, route, token, signal }) {
    signal.throwIfAborted();
    const origin = id + ":" + String(port);
    if (route === "page" || route === "script" || route === "worker")
      yield "ASSET " + Buffer.from({ page, script: app, worker }[route]).toString("base64");
    else if (route === "login") {
      const value = randomBytes(16).toString("hex");
      sessions.set(value, origin);
      yield "SESSION " + value;
    } else if (sessions.get(token) !== origin) yield "DENIED";
    else if (route === "sample") yield 'JSON {"ok":true}';
    else {
      yield "EVENT first";
      await wait(650, undefined, { signal });
      yield "EVENT second";
    }
  };
}
