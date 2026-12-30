/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：只在本机固定服务持锁期间受理已登记普通身份的请求。停用优先，迟到回调不再派发。
 */

import { once } from "node:events";
import { chmodSync, chownSync, lstatSync } from "node:fs";
import { createServer } from "node:net";
import { isDeepStrictEqual } from "node:util";
import { inspect } from "../native/files.ts";
import { owner } from "../remote/system.ts";
import { guard } from "./lab.ts";
import { entryDevice } from "./managed-service-entry-address.ts";
import { receiveEntry } from "./managed-service-entry-channel.ts";
import { dispatchEntry, type EntryRoutes } from "./managed-service-entry-envelope.ts";
import { entryScope, entrySocket, type EntryScope } from "./managed-service-entry-policy.ts";
import { servicePaths } from "./managed-service-unit.ts";
import { readSitePolicy } from "./managed-site-files.ts";

// measure 必须静态绑定本机已核准的身份及入口原件。它没有网络输入。
export async function serveEntry(routes: EntryRoutes, stop: AbortSignal, measure: () => EntryScope) {
  stop.throwIfAborted();
  const slot = entryScope.parse(measure());
  owner("/run", true);
  guard(!inspect(entrySocket));
  const cut = new AbortController();
  const signal = AbortSignal.any([stop, cut.signal]);
  const work = new Set<Promise<void>>();
  let ready = false;
  let failed = false;
  const server = createServer({ allowHalfOpen: true, pauseOnConnect: true });
  const closed = new Promise<void>((resolve) => server.once("close", resolve));
  function close() {
    ready = false;
    if (server.listening) server.close();
  }
  function fail() {
    failed = true;
    cut.abort();
  }
  server.listen(entrySocket);
  await once(server, "listening");
  server.on("error", fail);
  signal.addEventListener("abort", close, { once: true });
  try {
    signal.throwIfAborted();
    const created = lstatSync(entrySocket);
    guard(created.isSocket() && created.uid === 0 && created.nlink === 1);
    chownSync(entrySocket, 0, slot.uid);
    chmodSync(entrySocket, 0o660);
    function current() {
      signal.throwIfAborted();
      try {
        const stat = entryDevice(slot);
        guard(created.dev === stat.dev && created.ino === stat.ino);
        guard(isDeepStrictEqual(entryScope.parse(measure()), slot));
        return readSitePolicy(servicePaths.base);
      } catch (error) {
        fail();
        throw error;
      }
    }
    current();
    // 只处理单文档动作。套接字断开不释放仍在处理退役或对账的工作槽。
    server.on("connection", (socket) => {
      if (!ready || signal.aborted || work.size >= 4) {
        socket.destroy();
        return;
      }
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(30000)]);
      const job = receiveEntry(socket, slot.uid, deadline, (raw, active) =>
        dispatchEntry(raw, routes, current, active)
      );
      work.add(job);
      const settled = () => {
        work.delete(job);
      };
      // 没有合法回执就关闭本次入口，不发送堆栈、请求或内部异常内容。
      void job.then(settled, settled);
    });
    ready = true;
    await closed;
    guard(stop.aborted && !failed);
  } finally {
    close();
    cut.abort();
    await closed;
    // withManagedSite 先发出 contain 再等已登记的异步动作。这里仅等套接字关闭，
    // 否则恰在出现故障时会与等待 contain 的退役任务循环等待。
    signal.removeEventListener("abort", close);
    server.off("error", fail);
    guard(!inspect(entrySocket) && !failed);
  }
}
