/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：以既有 Windows 原生包单独组装 P01 图形验收包，不修改产品发行内容。
 */
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { endpoint } from "../../../packages/core/src/pairing/endpoint.ts";
import { checkedBytes, directory, fileHash, localPath, verifyFiles } from "../../native/files.ts";
import { client, manifest, releaseFiles, setup, windowsStore } from "../../native/package.ts";
import { sea } from "../../native/sea.ts";

const [sourcePath, buildPath, host] = process.argv.slice(2);
if (process.platform !== "win32" || !sourcePath || !buildPath) throw Error("需要 Windows 包及新目录");
const source = directory(sourcePath);
const build = localPath(buildPath);
const address = endpoint.parse({ host, port: 43627 });
const release = manifest.parse(JSON.parse(checkedBytes(join(source, "manifest.json")).toString("utf8")));
verifyFiles(source, release);
mkdirSync(build);
const output = join(build, "P01");
mkdirSync(output);
for (const name of [setup, "manifest.json", ...releaseFiles(release)])
  copyFileSync(join(source, name), join(output, name));
const hash = (file: string) => JSON.stringify(fileHash(join(output, file)));
await sea(build, "p01", "check.exe", {
  __P01_SETUP__: hash(setup),
  __P01_CLIENT__: hash(client),
  __MAESTRO_VAULT_SHA__: hash(windowsStore),
  __P01_HOST__: JSON.stringify(address.host)
});
copyFileSync(join(build, "check.exe"), join(output, "check.exe"));
const digest = fileHash(join(output, "check.exe")).toUpperCase();
const target = join(build, "Target.cs");
writeFileSync(
  target,
  `static class Target { public const string Digest = "${digest}", Host = "${address.host}"; }`,
  { flag: "wx" }
);
execFileSync(
  "C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe",
  [
    "/nologo",
    "/target:winexe",
    "/platform:x64",
    "/optimize+",
    "/warnaserror+",
    "/codepage:65001",
    "/reference:System.Windows.Forms.dll",
    "/reference:System.Drawing.dll",
    "/out:" + join(output, "P01.exe"),
    target,
    join(import.meta.dirname, "Launcher.cs")
  ],
  { stdio: "inherit" }
);
console.log("P01", release.version, fileHash(join(output, "P01.exe")));
