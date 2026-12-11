/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：将 Next 进程创建的子进程留在本次受管进程组。
 */
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";

/** @param {unknown[]} values */
function keepInGroup(values) {
  const index = Array.isArray(values[1]) || (values[1] == null && values.length > 2) ? 2 : 1;
  const options = values[index];
  if (typeof options === "object" && options !== null && "detached" in options && options.detached === true) {
    values[index] = { ...options, detached: false };
  }
}

childProcess.spawn = new Proxy(childProcess.spawn, {
  apply(target, thisArg, values) {
    keepInGroup(values);
    return Reflect.apply(target, thisArg, values);
  }
});
childProcess.fork = new Proxy(childProcess.fork, {
  apply(target, thisArg, values) {
    keepInGroup(values);
    /** @type {import("node:child_process").ChildProcess} */
    const child = Reflect.apply(target, thisArg, values);
    const options = values[2] ?? values[1];
    if (
      process.connected &&
      options?.env?.NEXT_PRIVATE_WORKER === "1" &&
      !process.env["NEXT_PRIVATE_WORKER"]
    ) {
      // 与 Next CLI 使用同一条服务就绪消息；fork 成功时服务可能还未启动。
      child.on("message", (message) => {
        if (
          typeof message === "object" &&
          message !== null &&
          "nextServerReady" in message &&
          message.nextServerReady === true &&
          process.connected
        )
          process.send?.({ type: "dev-service-ready" }, () => undefined);
      });
    }
    return child;
  }
});
syncBuiltinESMExports();
