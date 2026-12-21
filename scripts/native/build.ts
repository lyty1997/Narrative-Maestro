/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：用固定 Node.js 发行版分别生成安装程序和原生客户端，清单摘要嵌入安装程序。
 */

import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { client, digest, files, manifest, notice, setup, versionNumber } from "./package.ts";
import { fileHash, localPath } from "./files.ts";

const win = process.platform === "win32";
const runtime = "26.15.1";
const root = resolve(import.meta.dirname, "../..");
if (process.versions.node !== runtime || process.arch !== "x64" || (!win && process.platform !== "linux"))
  throw new Error("请使用 Windows 或 Linux x64 的官方 Node.js " + runtime + " 发行包");
if (process.argv.length !== 4) throw new Error("用法 node scripts/native/build.ts <全新绝对目录> <版本>");
const output = localPath(process.argv[2] ?? "");
const version = versionNumber.parse(process.argv[3]);

async function sea(dir: string, entry: string, name: string, define: Record<string, string>): Promise<void> {
  const main = join(dir, entry + ".mjs");
  const binary = join(dir, name);
  const bundle = await build({
    absWorkingDir: root,
    entryPoints: ["scripts/native/" + entry + ".ts"],
    bundle: true,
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
  const config = join(dir, entry + "-sea.json");
  writeFileSync(
    config,
    JSON.stringify({
      main,
      mainFormat: "module",
      output: binary,
      execArgvExtension: "none",
      disableExperimentalSEAWarning: true,
      useSnapshot: false,
      useCodeCache: false
    })
  );
  execFileSync(process.execPath, ["--build-sea", config], { stdio: "inherit" });
  if (!win) chmodSync(binary, 0o755);
}

async function pack(dir: string): Promise<void> {
  await sea(dir, "client", client, { __MAESTRO_VERSION__: JSON.stringify(version) });
  const licenses = [
    join(dirname(process.execPath), win ? "." : "..", "LICENSE"),
    join(dirname(fileURLToPath(import.meta.resolve("zod/package.json"))), "LICENSE")
  ].map((path) => readFileSync(path, "utf8"));
  writeFileSync(join(dir, notice), licenses.join("\n\n"));
  const body =
    JSON.stringify(
      manifest.parse({
        version,
        platform: process.platform,
        arch: process.arch,
        protocol: 2,
        files: Object.fromEntries(files.map((name) => [name, fileHash(join(dir, name))]))
      }),
      null,
      2
    ) + "\n";
  writeFileSync(join(dir, "manifest.json"), body);
  await sea(dir, "setup", setup, { __MAESTRO_MANIFEST__: JSON.stringify(digest(body)) });
  const archive = ["narrative-maestro", version, process.platform, process.arch].join("-") + ".tar.gz";
  const tar = win ? join(process.env["SystemRoot"] ?? "", "System32", "tar.exe") : "/usr/bin/tar";
  // 让系统创建进程时设置 Unicode 工作目录，避免 Windows tar.exe 将 -C 的中文参数转成问号。
  execFileSync(tar, ["-czf", join("..", archive), setup, "manifest.json", ...files], {
    cwd: dir,
    stdio: "inherit"
  });
  const sha = fileHash(join(output, archive));
  writeFileSync(join(output, "SHA256SUMS"), sha + "  " + archive + "\n", { flag: "wx" });
  console.log("原生包", archive, "SHA-256", sha);
}

mkdirSync(output, { mode: 0o700 });
const temp = mkdtempSync(join(output, "build-"));
try {
  await pack(temp);
} finally {
  rmSync(temp, { recursive: true, force: true });
}
