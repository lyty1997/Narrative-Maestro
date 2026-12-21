/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：用隔离文件验证清单、路径、预览冲突、故障保留旧登记及用户改写。
 */

import { afterEach, expect, it, vi } from "vitest";
import type * as Files from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from "node:fs";
import { createUuidV7 } from "@narrative-maestro/shared";
import {
  client,
  notice,
  digest,
  encode,
  manifest,
  installPath,
  receipt,
  windowsUse,
  compareVersion,
  type Registration
} from "../../scripts/native/package.ts";
import { checkedBytes, directory, localPath, readRegistration } from "../../scripts/native/files.ts";
import { addComputer } from "../../scripts/native/wizard.ts";
import { newRequest, storedRequest } from "../../scripts/native/device-request.ts";
import { sshProgram } from "../../scripts/native/ssh.ts";
import { apply, plan } from "../../scripts/native/install.ts";
import { holdVersion, versionInUse } from "../../scripts/native/version-use.ts";

const write = vi.hoisted(() => ({ fail: false, changed: false }));
const names = vi.hoisted(() => ({ short: "", long: "", resolved: "", missing: "", busy: "" }));
vi.mock("node:fs", async (load) => {
  const fs = await load<typeof Files>();
  return {
    ...fs,
    unlinkSync(path: Files.PathLike) {
      if (path === names.busy) throw Object.assign(new Error("正在运行"), { code: "EBUSY" });
      fs.unlinkSync(path);
    },
    // 在 Linux 上只模拟 Windows 同一目录的两种拼法。文件号和链接类型来自真实临时目录。
    lstatSync(...args: Parameters<typeof fs.lstatSync>) {
      if (names.missing && args[0] === names.missing) return;
      return fs.lstatSync(args[0] === names.short ? names.long : args[0], args[1]);
    },
    realpathSync: Object.assign(fs.realpathSync.bind(fs), {
      native: (path: string) => (path === names.short ? names.resolved : fs.realpathSync.native(path))
    }),
    writeFileSync(...args: Parameters<typeof fs.writeFileSync>) {
      const [file, data] = args;
      if (write.fail && typeof file === "number" && Buffer.isBuffer(data)) {
        fs.writeFileSync(file, write.changed ? "作者" : data.subarray(0, 3));
        throw new Error("磁盘配额不足");
      }
      fs.writeFileSync(...args);
    }
  };
});

const areas: string[] = [];
afterEach(() => {
  names.short = "";
  names.missing = "";
  names.busy = "";
  write.fail = false;
  for (const path of areas.splice(0)) rmSync(path, { recursive: true, force: true });
});

it("Windows 短路径与长路径指向同一目录时接受，指向另一目录时仍拒绝", () => {
  const { base, root, source } = area();
  names.short = join(base, "USERNA~1");
  names.long = root;
  names.resolved = root;
  expect(directory(names.short)).toBe(root);
  names.resolved = source;
  expect(() => {
    directory(names.short);
  }).toThrow("安装目录被替换");
});

it.each([false, true])("撤销本次部分写入，同时保留已改写内容 %s", (changed) => {
  const { root, source, old, next } = area();
  writeFileSync(join(source, client), "已有程序");
  writeFileSync(join(source, notice), "许可");
  const path = installPath(root, next.version);
  write.fail = true;
  write.changed = changed;
  expect(() => {
    apply(plan(root, next, old, old.entry), source);
  }).toThrow("新版本未启用");
  expect(readRegistration(root)).toEqual(old);
  expect(existsSync(join(root, ".maestro-install"))).toBe(false);
  if (changed) expect(readFileSync(path, "utf8")).toBe("作者");
  else expect(existsSync(dirname(path))).toBe(false);
});
function area() {
  const base = mkdtempSync(join(tmpdir(), "nm-check-pkg-"));
  areas.push(base);
  const root = join(base, "用户 甲");
  const source = join(base, "包");
  const path = installPath(root, "1.0.0");
  mkdirSync(dirname(path), { recursive: true });
  mkdirSync(source);
  const content = "已有程序";
  const old: Registration = {
    path,
    entry: { entry_id: createUuidV7(), assistant: "antigravity", target: { kind: "local", port: 3002 } },
    package: manifest.parse({
      version: "1.0.0",
      platform: process.platform,
      arch: process.arch,
      protocol: 2,
      files: { [client]: digest(content), [notice]: digest("许可") }
    })
  };
  const record = join(root, receipt);
  writeFileSync(record, encode(old));
  writeFileSync(path, content);
  writeFileSync(join(dirname(path), notice), "许可");
  const next = { ...old.package, version: "1.1.0" };
  return { base, root, source, old, next, record };
}

it("同版可同时运行，最后一个读者退出后才允许清理，期间未写入占用文件", () => {
  const { old } = area();
  const file = join(dirname(old.path), windowsUse);
  writeFileSync(file, "");
  expect(versionInUse(old)).toBe(false);
  const first = holdVersion(old);
  try {
    const second = holdVersion(old);
    try {
      expect(versionInUse(old)).toBe(true);
    } finally {
      second.close();
    }
    expect(versionInUse(old)).toBe(true);
  } finally {
    first.close();
  }
  expect(versionInUse(old)).toBe(false);
  expect(readFileSync(file)).toHaveLength(0);
  for (const suffix of ["-journal", "-wal", "-shm"]) expect(existsSync(file + suffix)).toBe(false);
});

it("拿到旧版读锁时登记已切换则拒绝执行，释放占用", () => {
  const { old, record } = area();
  writeFileSync(join(dirname(old.path), windowsUse), "");
  writeFileSync(record, encode({ ...old, entry: { ...old.entry, entry_id: createUuidV7() } }));
  expect(() => holdVersion(old)).toThrow("原登记已变化");
  expect(versionInUse(old)).toBe(false);
});

it.each(["缺失", "改写", "硬链接", "-journal", "-shm", "-wal"])(
  "无法核实版本占用时保留，拒绝操作异常文件 %s",
  (kind) => {
    const { old } = area();
    const file = join(dirname(old.path), windowsUse);
    if (kind === "硬链接") {
      writeFileSync(file, "");
      linkSync(file, file + ".user");
    } else if (kind === "改写") writeFileSync(file, "原件");
    else if (kind.startsWith("-")) {
      writeFileSync(file, "");
      writeFileSync(file + kind, "原件");
    }
    expect(versionInUse(old)).toBe(true);
    expect(() => holdVersion(old)).toThrow();
    if (kind === "缺失") expect(existsSync(file)).toBe(false);
    else if (kind === "硬链接") expect(readFileSync(file + ".user")).toHaveLength(0);
    else expect(readFileSync(kind === "改写" ? file : file + kind, "utf8")).toBe("原件");
  }
);

it("主程序仍占用时不拆掉同版本的依赖，仅移除原登记并提示核对", () => {
  const { root, source, old, next, record } = area();
  names.busy = old.path;
  const noticePath = join(dirname(old.path), notice);
  const warning = vi.spyOn(console, "error").mockImplementation(() => undefined);
  try {
    apply(plan(root, next, old, undefined), source);
    expect(existsSync(record)).toBe(false);
    expect(existsSync(old.path)).toBe(true);
    expect(warning).toHaveBeenCalledWith(expect.stringContaining("正在使用"));
    expect(existsSync(noticePath)).toBe(true);
  } finally {
    warning.mockRestore();
  }
});

it("清单严格限定平台、版本数字、架构、协议和固定文件", () => {
  const { next } = area();
  for (const extra of [
    { arch: "arm64" },
    { platform: process.platform === "linux" ? "win32" : "linux" },
    { protocol: 1 },
    { version: "01.0.1" },
    { version: "1.1.0/../../x" },
    { files: { ...next.files, "../用户": digest("改写") } },
    { files: { ...next.files, [client]: "0" } },
    { url: "https://example.invalid/" }
  ])
    expect(manifest.safeParse({ ...next, ...extra }).success).toBe(false);
  expect(compareVersion("1.10.0", "1.9.8")).toBeGreaterThan(0);
});

it("不接受相对路径、软硬链接、超大或自定义目标的登记", () => {
  const { base, root, record, old } = area();
  for (const path of ["relative", root + "/../elsewhere", root + "\nsecond"])
    expect(() => localPath(path)).toThrow();
  const link = join(base, "link");
  symlinkSync(root, link, process.platform === "win32" ? "junction" : "dir");
  expect(() => {
    directory(link);
  }).toThrow();
  const backup = join(base, "user");
  linkSync(record, backup);
  expect(() => readRegistration(root)).toThrow();
  expect(() => checkedBytes(old.path, 2)).toThrow();
  const another = area();
  writeFileSync(another.record, encode({ ...another.old, path: old.path }));
  expect(() => readRegistration(another.root)).toThrow();
  writeFileSync(another.record, encode(another.old).replace("3002", "3003"));
  expect(() => readRegistration(another.root)).toThrow();
});

it("预览被另一进程更新，旧操作不会覆盖当前登记", () => {
  const { root, source, old, next, record } = area();
  const candidate = plan(root, next, old, old.entry);
  const replacement = { ...old, entry: { ...old.entry, entry_id: createUuidV7() } };
  writeFileSync(record, encode(replacement));
  expect(() => {
    apply(candidate, source);
  }).toThrow("登记已变化");
  expect(readRegistration(root)).toEqual(replacement);
  expect(existsSync(dirname(installPath(root, next.version)))).toBe(false);
});

it("包内文件变化和新程序自检失败都保留原登记并撤回新目录", () => {
  const { root, source, old, next } = area();
  const target = dirname(installPath(root, next.version));
  const verify = () => {
    expect(() => {
      apply(plan(root, next, old, old.entry), source);
    }).toThrow("新版本未启用");
    expect(existsSync(target)).toBe(false);
    expect(readRegistration(root)).toEqual(old);
    expect(readFileSync(old.path, "utf8")).toBe("已有程序");
  };
  writeFileSync(join(source, client), "已替换");
  verify();
  writeFileSync(join(source, client), "已有程序");
  writeFileSync(join(source, notice), "许可");
  verify();
});

it("重复安装遇同版清单冲突、旧版降级和已有独占文件时保留现场", () => {
  const { root, source, old, next } = area();
  expect(() => plan(root, { ...next, version: "0.9.0" }, old, old.entry)).toThrow("回退");
  expect(() =>
    plan(root, { ...old.package, files: { ...old.package.files, [notice]: digest("其他") } }, old, old.entry)
  ).toThrow("冲突");
  const lock = join(root, ".maestro-install");
  writeFileSync(lock, "既有");
  expect(() => {
    apply(plan(root, next, old, old.entry), source);
  }).toThrow();
  expect(readFileSync(lock, "utf8")).toBe("既有");
  expect(readRegistration(root)).toEqual(old);
});

it("系统 OpenSSH 缺失会提示安装，不发起申请或改写已有目标", async () => {
  const { old, root } = area();
  names.missing = sshProgram();
  const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
  const ask = vi.fn(() => Promise.resolve("1"));
  try {
    expect(await addComputer(old, ask, new AbortController().signal)).toBe(1);
    expect(error).toHaveBeenCalledWith(expect.stringContaining("可选功能"));
    expect(ask).not.toHaveBeenCalled();
    expect(existsSync(join(root, "requests"))).toBe(false);
    expect(readRegistration(root)).toEqual(old);
  } finally {
    error.mockRestore();
  }
});
it("再次导出先核对原入口、专用文件权限和实际公钥，不能用另一份申请的身份", () => {
  const { old, root, record } = area();
  const first = newRequest(old, "第一份", false);
  const second = newRequest(old, "第二份", false);
  const folder = join(root, "requests", first.data.request_id);
  const other = join(root, "requests", second.data.request_id);
  expect(storedRequest(old, folder)).toEqual(first);
  const changed = { ...old, entry: { ...old.entry, entry_id: createUuidV7() } };
  writeFileSync(record, encode(changed));
  expect(() => storedRequest(old, folder)).toThrow();
  expect(() => storedRequest(changed, folder)).toThrow();
  writeFileSync(record, encode(old));
  const copy = join(folder, "copy");
  linkSync(join(folder, "identity"), copy);
  expect(() => storedRequest(old, folder)).toThrow();
  rmSync(copy);
  writeFileSync(join(folder, "identity"), readFileSync(join(other, "identity")));
  expect(() => storedRequest(old, folder)).toThrow();
  expect(storedRequest(old, other)).toEqual(second);
  expect(readRegistration(root)).toEqual(old);
});
