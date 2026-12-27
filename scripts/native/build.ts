/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：用固定 Node.js 发行版分别生成安装程序和原生客户端，清单摘要嵌入安装程序。
 */

import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { matchWriter } from "../remote/restrictions.ts";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { sea, runtime } from "./sea.ts";
import {
  client,
  digest,
  files,
  manifest,
  notice,
  setup,
  versionNumber,
  windowsStore,
  windowsReminder,
  windowsUse
} from "./package.ts";
import { fileHash, localPath } from "./files.ts";

const win = process.platform === "win32";
if (process.versions.node !== runtime || process.arch !== "x64" || (!win && process.platform !== "linux"))
  throw new Error("请使用 Windows 或 Linux x64 的官方 Node.js " + runtime + " 发行包");
if (process.argv.length !== 4) throw new Error("用法 node scripts/native/build.ts <全新绝对目录> <版本>");
const output = localPath(process.argv[2] ?? "");
const version = versionNumber.parse(process.argv[3]);

// 使用构建机上的 .NET Framework。安装和登录只执行随版本校验的依赖，不在作者电脑编译。
function buildComponent(dir: string, name: typeof windowsStore | typeof windowsReminder) {
  if (!win) return "";
  const compiler = join(
    process.env["SystemRoot"] ?? "C:\\Windows",
    "Microsoft.NET",
    "Framework64",
    "v4.0.30319",
    "csc.exe"
  );
  execFileSync(
    compiler,
    [
      "/nologo",
      "/noconfig",
      "/target:exe",
      "/platform:x64",
      "/optimize+",
      "/warnaserror+",
      "/codepage:65001",
      "/reference:System.dll",
      ...(name === windowsReminder
        ? [
            "/reference:System.Drawing.dll",
            "/reference:System.Windows.Forms.dll",
            "/reference:System.Core.dll"
          ]
        : []),
      "/out:" + name,
      join(import.meta.dirname, name === windowsStore ? "WindowsVault.cs" : "WindowsReminder.cs")
    ],
    { cwd: dir, stdio: "inherit" }
  );
  const sha = fileHash(join(dir, name));
  console.log("Windows 本机组件", name, "SHA-256", sha);
  return sha;
}
async function pack(dir: string): Promise<void> {
  const store = {
    __MAESTRO_VAULT_SHA__: JSON.stringify(buildComponent(dir, windowsStore)),
    __MAESTRO_REMINDER_SHA__: JSON.stringify(buildComponent(dir, windowsReminder))
  };
  await sea(dir, "client", client, { ...store, __MAESTRO_VERSION__: JSON.stringify(version) });
  const licenses = [
    join(dirname(process.execPath), win ? "." : "..", "LICENSE"),
    join(dirname(fileURLToPath(import.meta.resolve("zod/package.json"))), "LICENSE")
  ].map((path) => readFileSync(path, "utf8"));
  writeFileSync(join(dir, notice), licenses.join("\n\n"));
  if (win) writeFileSync(join(dir, windowsUse), "", { flag: "wx" });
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
  await sea(dir, "setup", setup, { ...store, __MAESTRO_MANIFEST__: JSON.stringify(digest(body)) });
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
  // 管理员组件单独交付，绝不随用户安装包写入或启用。
  if (!win) {
    const gate = "maestro-gate";
    await sea(dir, "gate", gate, {});
    const manager = "maestro-writer";
    await sea(dir, "writer", manager, { __MAESTRO_GATE__: JSON.stringify(fileHash(join(dir, gate))) });
    const writer = join(output, "writer");
    mkdirSync(writer, { mode: 0o700 });
    for (const file of [gate, manager, notice]) copyFileSync(join(dir, file), join(writer, file));
    writeFileSync(join(writer, "writer.conf"), matchWriter, { flag: "wx" });
    const sums = [gate, manager, notice, "writer.conf"]
      .map((name) => fileHash(join(writer, name)) + "  " + name + "\n")
      .join("");
    writeFileSync(join(writer, "SHA256SUMS"), sums, { flag: "wx" });
  }
}

mkdirSync(output, { mode: 0o700 });
const temp = mkdtempSync(join(output, "build-"));
try {
  await pack(temp);
} finally {
  rmSync(temp, { recursive: true, force: true });
}
