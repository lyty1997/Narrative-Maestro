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
    return Reflect.apply(target, thisArg, values);
  }
});
syncBuiltinESMExports();
