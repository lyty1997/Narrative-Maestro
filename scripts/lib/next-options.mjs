/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：为受管 Next 开发进程注入子进程归组配置。
 */
import { cp, symlink, writeFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";

const preload = new URL("./managed-next.mjs", import.meta.url).href;

/** @param {NodeJS.ProcessEnv} env @returns {NodeJS.ProcessEnv} */
export function managedNextEnvironment(env) {
  return {
    ...env,
    NODE_OPTIONS: `${env["NODE_OPTIONS"] ?? ""} --import ${JSON.stringify(preload)}`.trim(),
    __NEXT_DEV_WAIT_FOR_TURBOPACK_SHUTDOWN: "1"
  };
}

/** @param {string} root 工作区根目录。Next build 会清理真实应用的 distDir。 */
export function testWebAppParent(root) {
  return join(root, ".vitest", "next-apps");
}

/** Next 会在应用根写 next-env.d.ts 和 tsconfig，测试必须拥有整个应用根。
 * @param {string} web @param {string} directory */
export async function prepareTestWebApp(web, directory) {
  for (const name of ["app", "src", "instrumentation-client.ts", "next.config.ts", "package.json"]) {
    await cp(join(web, name), join(directory, name), { recursive: true });
  }
  // 位于独立目录的夹具复用 Web 的 pnpm 依赖，配置、类型和构建输出由夹具自己持有。
  await symlink(join(web, "node_modules"), join(directory, "node_modules"), "dir");
  await writeFile(
    join(directory, "tsconfig.json"),
    JSON.stringify({
      extends: relative(directory, join(web, "tsconfig.json")).split(sep).join("/"),
      compilerOptions: { tsBuildInfoFile: "./.next/cache/web.tsbuildinfo" },
      include: ["next-env.d.ts", "**/*.ts", "**/*.tsx"],
      exclude: ["node_modules"]
    })
  );
}

/** @param {string} logs */
export function nextOriginFromLogs(logs) {
  const clean = logs.replace(/\u001b\[[0-?]*[ -/]*[@-~]/gu, "");
  const port = /Local:\s+https?:\/\/(?:127\.0\.0\.1|localhost):(\d+)(?=\s)/u.exec(clean)?.[1];
  return port ? `http://127.0.0.1:${port}` : undefined;
}
