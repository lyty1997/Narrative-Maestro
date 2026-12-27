/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：用固定 Node.js 发行版分别生成安装程序和原生客户端，清单摘要嵌入安装程序。
 */

import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { matchWriter } from "../remote/restrictions.ts";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { sea } from "./sea.ts";
import { runtime, runtimeFor } from "./downloads.ts";
import {
  digest,
  packageFor,
  notice,
  versionNumber,
  windowsStore,
  windowsDesktop,
  windowsReminder,
  windowsUse
} from "./package.ts";
import { fileHash, localPath } from "./files.ts";

const host = process.platform;
if (process.versions.node !== runtime || process.arch !== "x64" || (host !== "win32" && host !== "linux"))
  throw new Error("请使用 Windows 或 Linux x64 的官方 Node.js " + runtime + " 发行包");
const cross = host === "linux" && process.argv.length === 5 && process.argv[4] === "--target=win32-x64";
if (!cross && process.argv.length !== 4)
  throw new Error("用法 node scripts/native/build.ts <全新绝对目录> <版本> [--target=win32-x64（仅 Linux）]");
const platform = cross ? "win32" : host;
const win = platform === "win32";
const { client, setup, files: knownFiles, manifest } = packageFor(platform);
const files = knownFiles.filter((name) => name !== windowsReminder);
const output = localPath(process.argv[2] ?? "");
const version = versionNumber.parse(process.argv[3]);

// 两个编译器使用同一组 x64 和框架引用参数，作者电脑无须安装 Mono 或编译器。
function buildComponent(dir: string, name: typeof windowsStore | typeof windowsDesktop) {
  const desktop = name === windowsDesktop;
  if (!win) return "";
  const compiler = cross
    ? "mcs"
    : join(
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
      desktop ? "/target:winexe" : "/target:exe",
      "/platform:x64",
      "/optimize+",
      "/warnaserror+",
      "/codepage:65001",
      "/reference:System.dll",
      ...(desktop
        ? [
            "/reference:System.Windows.Forms.dll",
            "/reference:System.Drawing.dll",
            "/reference:System.Core.dll"
          ]
        : []),
      "/out:" + name,
      join(import.meta.dirname, desktop ? "WindowsDesktop.cs" : "WindowsVault.cs")
    ],
    { cwd: dir, stdio: "inherit" }
  );
  const sha = fileHash(join(dir, name));
  console.log("Windows 本机组件", name, "SHA-256", sha);
  return sha;
}
// 只在构建目录处理本次生成的 x64 SEA。Explorer 双击时无需先创建控制台，
// MCP、诊断和安装自动化继续使用父进程显式提供的标准流。
function windowed(file: string) {
  const bytes = readFileSync(file);
  const pe = bytes.readUInt32LE(60);
  const optional = pe + 24;
  if (
    bytes.readUInt16LE(0) !== 0x5a4d ||
    bytes.readUInt32LE(pe) !== 0x4550 ||
    bytes.readUInt16LE(pe + 4) !== 0x8664 ||
    bytes.readUInt16LE(optional) !== 0x20b ||
    bytes.readUInt16LE(optional + 68) !== 3
  )
    throw Error("不支持的 Windows SEA 格式");
  bytes.writeUInt16LE(2, optional + 68);
  bytes.writeUInt32LE(0, optional + 64);
  writeFileSync(file, bytes);
}
async function pack(dir: string): Promise<void> {
  const store = {
    __MAESTRO_DESKTOP_SHA__: JSON.stringify(buildComponent(dir, windowsDesktop)),
    __MAESTRO_VAULT_SHA__: JSON.stringify(buildComponent(dir, windowsStore))
  };
  const executable = cross ? await runtimeFor(dir, true) : undefined;
  await sea(dir, "client", client, { ...store, __MAESTRO_VERSION__: JSON.stringify(version) }, executable);
  if (win) windowed(join(dir, client));
  const core = createRequire(new URL("../../packages/core/package.json", import.meta.url));
  const bonjour = core.resolve("bonjour-service");
  const multicast = createRequire(bonjour).resolve("multicast-dns");
  const packet = createRequire(multicast).resolve("dns-packet");
  const notices = [
    join(dirname(fileURLToPath(import.meta.resolve("@modelcontextprotocol/server"))), "..", "LICENSE"),
    join(
      dirname(
        createRequire(import.meta.resolve("@modelcontextprotocol/server")).resolve(
          "@modelcontextprotocol/core"
        )
      ),
      "..",
      "LICENSE"
    ),
    join(
      dirname(
        createRequire(import.meta.resolve("@modelcontextprotocol/server")).resolve("@opentelemetry/api")
      ),
      "..",
      "..",
      "LICENSE"
    ),
    join(dirname(fileURLToPath(import.meta.resolve("smol-toml"))), "..", "LICENSE"),
    join(dirname(fileURLToPath(import.meta.resolve("jsonc-parser"))), "..", "..", "LICENSE.md"),
    join(dirname(core.resolve("@serenity-kit/opaque")), "..", "LICENSE"),
    join(dirname(core.resolve("jose")), "..", "..", "LICENSE.md"),
    join(dirname(bonjour), "..", "LICENSE"),
    ...[
      createRequire(bonjour).resolve("fast-deep-equal"),
      multicast,
      packet,
      createRequire(multicast).resolve("thunky"),
      createRequire(packet).resolve("@leichtgewicht/ip-codec")
    ].map((file) => join(dirname(file), "LICENSE"))
  ];
  const licenses = [
    ...notices,
    join(dirname(executable ?? process.execPath), win ? "." : "..", "LICENSE"),
    join(dirname(fileURLToPath(import.meta.resolve("zod/package.json"))), "LICENSE")
  ].map((path) => readFileSync(path, "utf8"));
  writeFileSync(join(dir, notice), licenses.join("\n\n"));
  if (win) writeFileSync(join(dir, windowsUse), "", { flag: "wx" });
  const body =
    JSON.stringify(
      manifest.parse({
        version,
        platform,
        arch: process.arch,
        protocol: 2,
        files: Object.fromEntries(files.map((name) => [name, fileHash(join(dir, name))]))
      }),
      null,
      2
    ) + "\n";
  writeFileSync(join(dir, "manifest.json"), body);
  await sea(
    dir,
    "setup",
    setup,
    { ...store, __MAESTRO_MANIFEST__: JSON.stringify(digest(body)) },
    executable
  );
  if (win) windowed(join(dir, setup));
  const archive = ["narrative-maestro", version, platform, process.arch].join("-") + ".tar.gz";
  const tar =
    host === "win32" ? join(process.env["SystemRoot"] ?? "", "System32", "tar.exe") : "/usr/bin/tar";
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
