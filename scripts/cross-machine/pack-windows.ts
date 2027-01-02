/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：打包专用 Windows 来宾的执行器和离线检查，不携带工作目录、助手配置或浏览器登录状态。
 */
import { build } from "esbuild";
import { copyFileSync, cpSync, mkdirSync, realpathSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { runtime } from "../native/downloads.ts";
import { fileHash, localPath } from "../native/files.ts";
import { guard } from "./lab.ts";

guard(process.platform === "win32" && process.arch === "x64" && process.versions.node === runtime);
const dest = localPath(process.argv[2] ?? "");
mkdirSync(dest);
const dir = join(dest, "runtime");
mkdirSync(dir);
const node = dirname(process.execPath);
for (const file of ["node.exe", "LICENSE"]) copyFileSync(join(node, file), join(dir, file));
const browser = dirname(realpathSync(fileURLToPath(import.meta.resolve("playwright-core/package.json"))));
cpSync(browser, join(dir, "node_modules", "playwright-core"), {
  recursive: true,
  errorOnExist: true,
  force: false
});
// 使用系统 UI Automation 程序集。测试来宾无需安装脚本解释器或改变脚本执行策略。
const framework = "C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319";
execFileSync(
  join(framework, "csc.exe"),
  [
    "/nologo",
    "/noconfig",
    "/platform:x64",
    "/codepage:65001",
    "/warnaserror+",
    "/reference:System.dll,System.Core.dll,System.Management.dll,System.Web.Extensions.dll,Accessibility.dll",
    ...["UIAutomationClient", "UIAutomationTypes", "WindowsBase"].map(
      (name) => "/reference:" + join(framework, "WPF", name + ".dll")
    ),
    "/out:" + join(dir, "lab-desktop.exe"),
    join(import.meta.dirname, "LabDesktop.cs")
  ],
  { stdio: "inherit" }
);
await build({
  entryPoints: ["windows-check", "windows-live", "windows-clean", "windows-task", "suite"].map((name) =>
    join(import.meta.dirname, name + ".ts")
  ),
  outdir: dir,
  outExtension: { ".js": ".mjs" },
  external: ["playwright-core"],
  platform: "node",
  format: "esm",
  bundle: true,
  splitting: true,
  target: "node26",
  minify: true,
  banner: {
    js: "import {createRequire as nmRequire} from 'node:module';const require=nmRequire(import.meta.url);"
  }
});
const archive = join(dest, "runner.tar.gz");
execFileSync("C:\\Windows\\System32\\tar.exe", ["-czf", archive, "."], { cwd: dir });
console.log(fileHash(archive));
