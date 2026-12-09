/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：为受管 Next 开发进程注入子进程归组配置。
 */
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const preload = join(dirname(fileURLToPath(import.meta.url)), "managed-next.mjs");

/** @param {NodeJS.ProcessEnv} env @returns {NodeJS.ProcessEnv} */
export function managedNextEnvironment(env) {
  return {
    ...env,
    NODE_OPTIONS: `${env["NODE_OPTIONS"] ?? ""} --import ${JSON.stringify(preload)}`.trim(),
    __NEXT_DEV_WAIT_FOR_TURBOPACK_SHUTDOWN: "1"
  };
}
