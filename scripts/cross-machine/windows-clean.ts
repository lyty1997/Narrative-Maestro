/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：仅在已回收的专用运行目录内用安装器移除当前普通账号的临时客户端。
 */
import { execFileSync } from "node:child_process";
import { closeSync, openSync, readdirSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { desktopRoot, trustedPackage } from "./desktop.ts";
import { guard, inventory, owner } from "./lab.ts";
import { trial } from "./live-link.ts";
import {
  checkedBytes,
  directory,
  inspect,
  readRegistration,
  sameFile,
  verifyFiles
} from "../native/files.ts";
import { digest, receipt, releaseFiles } from "../native/package.ts";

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
  guard(process.platform === "win32" && process.argv.length === 4);
  const run = trial.parse(process.argv[2]);
  const user = process.argv[3] ?? "";
  const out = directory(desktopRoot(run, user, userInfo().username));
  const root = dirname(out);
  const read = (name: string): unknown => JSON.parse(checkedBytes(join(root, name)).toString("utf8"));
  const slot = inventory.parse(read("slot.json"));
  const claim = retired.parse(read("retired.json"));
  guard(slot.slot === run && claim.run === run && slot.writer === "192.168.0.164");
  const lab = user === slot.windows.user ? slot : { ...slot, windows: slot.windowsB, windowsB: slot.windows };
  guard(lab.windows.instance === "35d23f71-14f3-4621-a6ff-ec6451273084");
  const { build, round } = claim;
  const { dest, exe, release } = trustedPackage(lab, {
    slot: run,
    run,
    build,
    round,
    version: lab.version,
    sha256: lab.packages[build]
  });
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
  const sessions = join(dest, ".maestro-sessions");
  const index = join(sessions, "checks");
  if (inspect(sessions)) {
    const creationLock = join(sessions, "owner");
    const withOwner = !!inspect(creationLock);
    contents(sessions, withOwner ? ["checks", "owner"] : ["checks"]);
    if (withOwner) cleanupFiles.push(owned(creationLock));
    cleanupFiles.push(owned(index));
    cleanupDirs.push(sessions);
    names.push(".maestro-sessions");
  }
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
  if (inspect(sessions)) {
    contents(sessions, ["checks"]);
    const db = new DatabaseSync(index, { readOnly: true, defensive: true, allowExtension: false });
    try {
      db.exec("PRAGMA trusted_schema=OFF");
      guard(db.prepare("SELECT count(*) AS n FROM checks").get()?.["n"] === 0);
    } finally {
      db.close();
    }
  }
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
