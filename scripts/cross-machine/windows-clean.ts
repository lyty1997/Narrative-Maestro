/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：仅在已回收的专用运行目录内用安装器移除当前普通账号的临时客户端。
 */
import { execFileSync } from "node:child_process";
import { closeSync, openSync, readdirSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { desktopRoot, trustedPackage, verifyMachine } from "./desktop.ts";
import { guard, owner } from "./lab.ts";
import { desktopSlot, parseLabRecord } from "./dedicated.ts";
import { trial } from "./live-link.ts";
import { captureSessions } from "./session-cleanup.ts";
import { hasCreator } from "../native/cache.ts";
import {
  checkedBytes,
  directory,
  inspect,
  readRegistration,
  sameFile,
  verifyFiles
} from "../native/files.ts";
import { digest, receipt, releaseFiles } from "../native/package.ts";
import { verifyDesktopProgress } from "./desktop-progress.ts";

// slot.json 与 retired.json 只能由控制端在运行目录写入。后者必须等 164 禁用回读和卷回收成功。
const retired = z.strictObject({
  run: trial,
  build: owner.shape.build,
  round: owner.shape.round,
  devices: z.array(z.hash("sha256")).max(2)
});
function contents(folder: string, expected: string[]) {
  guard(isDeepStrictEqual(readdirSync(directory(folder)).sort(), expected.sort()));
}
function owned(file: string) {
  const before = inspect(file);
  guard(before && sameFile(before, before));
  return () => {
    directory(dirname(file));
    guard(sameFile(before, inspect(file)));
    unlinkSync(file);
  };
}
let step = "claim";
function cleanup() {
  const managed = process.argv.length === 5 && process.argv[4] === "--managed-workbench";
  guard(process.platform === "win32" && (process.argv.length === 4 || managed));
  const run = trial.parse(process.argv[2]);
  const user = process.argv[3] ?? "";
  const out = directory(desktopRoot(run, user, userInfo().username));
  const root = dirname(out);
  const lab = desktopSlot(checkedBytes(join(root, "slot.json")), run, user);
  verifyMachine(lab.windows.instance);
  const claim = parseLabRecord(checkedBytes(join(root, "retired.json")), retired);
  guard(claim.run === run);
  const { build, round } = claim;
  const { dest, exe, release } = trustedPackage(
    lab,
    {
      slot: run,
      run,
      build,
      round,
      version: lab.version,
      sha256: lab.packages[build]
    },
    managed
  );
  step = "registration";
  const row = readRegistration(dest);
  guard(
    row &&
      isDeepStrictEqual(row.package, release) &&
      !row.mcp_hosts?.length &&
      !row.skill_sha256 &&
      !Object.keys(row.skill_copies ?? {}).length
  );
  const version = dirname(row.path);
  contents(version, releaseFiles(release));
  verifyFiles(version, release);
  const names = [receipt, "v" + release.version];
  const target = row.entry.target;
  if (managed) {
    guard(target?.kind === "ssh" && claim.devices.length === 2 && claim.devices[0] !== claim.devices[1]);
    guard(claim.devices[user === "nm-lab-a" ? 0 : 1] === digest(run + ":" + target.device_id));
    verifyDesktopProgress(
      out,
      { run, build, round },
      user === "nm-lab-a" ? "a" : "b",
      digest(run + ":" + target.device_id)
    );
  }
  const cleanupFiles: (() => void)[] = [];
  const cleanupDirs: string[] = [];
  step = "device";
  if (target) {
    guard(target.kind === "ssh" && target.host === lab.writer && digest(target.host_key) === lab.hostKey);
    guard(claim.devices.includes(digest(run + ":" + target.device_id)));
    const devices = join(dest, "devices");
    const requests = join(dest, "requests");
    contents(requests, []);
    contents(devices, [target.device_id]);
    const dir = join(devices, target.device_id);
    const files = ["request.json", "answer.json", "identity.pub", "identity", "known_hosts"];
    contents(dir, files);
    for (const name of files) cleanupFiles.push(owned(join(dir, name)));
    cleanupDirs.push(dir, devices, requests);
    names.push("devices", "requests");
  }
  const sessions = captureSessions(dest, () => hasCreator(row));
  if (sessions.present) names.push(".maestro-sessions");
  contents(dest, names);
  step = "uninstall";
  const input = join(out, "uninstall.txt");
  writeFileSync(input, ["3", dest, "YES", ""].join("\n"), { flag: "wx" });
  const dropInput = owned(input);
  const fd = openSync(input, "r");
  try {
    execFileSync(exe, [], { cwd: out, windowsHide: true, timeout: 60000, stdio: [fd, "ignore", "pipe"] });
  } finally {
    closeSync(fd);
    dropInput();
  }
  guard(!inspect(version) && !inspect(join(dest, receipt)));
  step = "index";
  contents(
    dest,
    names.filter((name) => name !== receipt && name !== "v" + release.version)
  );
  sessions.remove();
  step = "residue";
  for (const remove of cleanupFiles) remove();
  for (const dir of cleanupDirs) rmdirSync(directory(dir));
  rmdirSync(directory(dest));
  guard(!inspect(dest));
}
try {
  cleanup();
} catch {
  console.error("WINDOWS_CLEAN_FAILED_" + step);
  process.exitCode = 1;
}
