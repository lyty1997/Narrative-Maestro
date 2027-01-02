/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：执行产品 Worker 源码，用真实消息端口连接页面，替换浏览器宿主提供的 fetch。
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { runInNewContext } from "node:vm";
import {
  workbenchApi as allowed,
  writerStream,
  responseFields,
  createUuidV7,
  type AuthMeResponse
} from "@narrative-maestro/shared";

export const webAuthor: AuthMeResponse = {
  user: { id: createUuidV7(), name: null, email: "test@example.test", image: null, timezone: "UTC" },
  tenant: { id: createUuidV7(), name: "虚构", role: "owner", plan: "free" },
  features: { graph_builder: false, stylist: false, import_analysis: false }
};

export function workbenchWorker(fetch: (path: string, init: RequestInit) => Promise<Response>) {
  const self: { onconnect?: (e: { ports: MessagePort[] }) => void } = {};
  const source = readFileSync(
    resolve(import.meta.dirname, "../../apps/web/public/maestro-worker.js"),
    "utf8"
  );
  runInNewContext(source.replace(/^import \{[^}]*\} from "[^"]*workbench-policy\.mjs";$/mu, ""), {
    self,
    Headers,
    ReadableStream,
    AbortController,
    AbortSignal,
    fetch,
    allowed,
    responseFields,
    writerStream
  });
  const connect = self.onconnect;
  if (!connect) throw Error("Worker 未注册");
  return () => {
    const page = new MessageChannel();
    connect({ ports: [page.port2] });
    return page;
  };
}
