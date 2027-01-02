/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：用同一锁定版本的官方运行时构建助手端和写作机端的独立程序。
 */

import { execFileSync } from "node:child_process";
import { chmodSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { build } from "esbuild";
import { runtime } from "./downloads.ts";

const root = resolve(import.meta.dirname, "../..");
export const seaConfig = (main: string, output: string, executable?: string): string =>
  JSON.stringify({
    main,
    mainFormat: "module",
    executable,
    output,
    execArgvExtension: "none",
    disableExperimentalSEAWarning: true,
    useSnapshot: false,
    useCodeCache: false
  });
type Entry = "client" | "setup" | "gate" | "writer" | "p01";
export async function bundleSea(dir: string, entry: Entry, define: Record<string, string>): Promise<string> {
  if (process.versions.node !== runtime || process.arch !== "x64") throw new Error("构建运行时不匹配");
  const main = join(dir, entry + ".mjs");
  const bundle = await build({
    absWorkingDir: root,
    entryPoints: [
      entry === "p01"
        ? "scripts/remote-check/p01/p01.ts"
        : (entry === "gate" || entry === "writer" ? "scripts/remote/" : "scripts/native/") + entry + ".ts"
    ],
    bundle: true,
    // jsonc-parser 默认 UMD 入口在单文件中仍会动态 require 相对路径，改为静态 ESM。
    alias: { "jsonc-parser": "jsonc-parser/lib/esm/main.js" },
    // 将 Bonjour 的 CommonJS 内建模块引用静态绑定到 SEA 中的 node: 模块。
    plugins:
      entry === "client" || entry === "p01"
        ? [
            {
              name: "sea-builtins",
              setup(builder) {
                builder.onResolve({ filter: /^(buffer|events|os|dgram)$/ }, (args) => ({
                  path: args.path,
                  namespace: "builtin"
                }));
                builder.onLoad({ filter: /.*/, namespace: "builtin" }, (args) => ({
                  contents: 'import m from "node:' + args.path + '";module.exports=m;'
                }));
              }
            }
          ]
        : [],
    platform: "node",
    target: "node26",
    format: "esm",
    outfile: main,
    define,
    metafile: true
  });
  for (const result of Object.values(bundle.metafile.outputs)) {
    if (result.imports.some((dep) => !dep.path.startsWith("node:"))) throw new Error("包中存在外部运行依赖");
  }
  return main;
}

export async function sea(
  dir: string,
  entry: Entry,
  name: string,
  define: Record<string, string>,
  executable?: string
): Promise<void> {
  const main = await bundleSea(dir, entry, define);
  const binary = join(dir, name);
  const config = join(dir, entry + "-sea.json");
  writeFileSync(config, seaConfig(main, binary, executable));
  execFileSync(process.execPath, ["--build-sea", config], { stdio: "inherit" });
  if (process.platform !== "win32" && !executable) chmodSync(binary, 0o755);
}
