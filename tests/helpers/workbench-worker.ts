/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：执行产品 Worker 源码，用真实消息端口连接页面，替换浏览器宿主提供的 fetch。
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { runInNewContext } from "node:vm";
import { workbenchApi as allowed, writerStream } from "@narrative-maestro/shared";

export function workbenchWorker(fetch: (path: string, init: RequestInit) => Promise<Response>) {
  const self: { onconnect?: (e: { ports: MessagePort[] }) => void } = {};
  const source = readFileSync(
    resolve(import.meta.dirname, "../../apps/web/public/maestro-worker.js"),
    "utf8"
  );
  runInNewContext(source.replace(/^import .*workbench-policy\.mjs";$/mu, ""), {
    self,
    Headers,
    AbortController,
    AbortSignal,
    fetch,
    allowed,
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
