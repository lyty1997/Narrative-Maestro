/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：用隔离文件验证清单、路径、预览冲突、故障保留旧登记及用户改写。
 */

import { afterEach, expect, it, vi } from "vitest";
import type * as Child from "node:child_process";
import type * as Files from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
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
  packageFor,
  installPath,
  ownerOf,
  receipt,
  windowsUse,
  compareVersion,
  type Registration
} from "../../scripts/native/package.ts";
import { seaConfig } from "../../scripts/native/sea.ts";
import { checkedBytes, directory, localPath, readRegistration } from "../../scripts/native/files.ts";
import { addComputer } from "../../scripts/native/wizard.ts";
import { newRequest, storedRequest } from "../../scripts/native/device-request.ts";
import { sshProgram } from "../../scripts/native/ssh.ts";
import {
  apply,
  commitUpgrade,
  migrationPreview,
  plan,
  UnresolvedOperations
} from "../../scripts/native/install.ts";
import { chooseRoot } from "../../scripts/native/upgrade.ts";
import { installer } from "../../scripts/native/desktop-install.ts";
import { transaction } from "../../scripts/native/cache.ts";
import { holdVersion, versionInUse } from "../../scripts/native/version-use.ts";

// 安装夹具的程序是占位文本，仅在指定路径模拟 --version。实际包的自检由实机验收覆盖。
const versionCheck = vi.hoisted(() => ({ path: "" }));
vi.mock("node:child_process", async (load) => {
  const child = await load<typeof Child>();
  return {
    ...child,
    execFileSync(file: string, args: string[], options: Child.ExecFileSyncOptions) {
      if (file === versionCheck.path && args.length === 1 && args[0] === "--version")
        return "Narrative Maestro 1.1.0 v2";
      return child.execFileSync(file, args, options);
    }
  };
});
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

it("交叉包用目标平台的程序、组件与清单，运行时仍拒绝异平台安装", () => {
  const windows = packageFor("win32");
  const linux = packageFor("linux");
  expect(windows.setup).toBe("maestro-setup.exe");
  expect(windows.files).toEqual([
    "narrative-maestro.exe",
    "NOTICE.txt",
    "maestro-vault.exe",
    "maestro-reminder.exe",
    "maestro-use.lock",
    "maestro-desktop.exe"
  ]);
  expect(linux.setup).toBe("maestro-setup");
  expect(linux.files).toEqual(["narrative-maestro", "NOTICE.txt"]);
  for (const [platform, target, other] of [
    ["win32", windows, linux],
    ["linux", linux, windows]
  ] as const) {
    const release = {
      version: "1.3.1",
      protocol: 2,
      arch: "x64",
      platform,
      files: Object.fromEntries(target.files.map((file) => [file, digest(file === windowsUse ? "" : file)]))
    };
    expect(target.manifest.safeParse(release).success).toBe(process.arch === "x64");
    expect(other.manifest.safeParse(release).success).toBe(false);
    expect(manifest.safeParse(release).success).toBe(process.platform === platform && process.arch === "x64");
    expect(
      target.manifest.safeParse({ ...release, files: { ...release.files, [other.client]: digest("") } })
        .success
    ).toBe(false);
  }
});

it("只有交叉构建显式指定目标 Node，两种入口都关闭快照和代码缓存", () => {
  for (const entry of ["client", "setup"]) {
    expect(JSON.parse(seaConfig(entry, "native"))).not.toHaveProperty("executable");
    expect(JSON.parse(seaConfig(entry, "win.exe", "/runtime/node.exe"))).toMatchObject({
      main: entry,
      output: "win.exe",
      executable: "/runtime/node.exe",
      execArgvExtension: "none",
      useSnapshot: false,
      useCodeCache: false
    });
  }
});
afterEach(() => {
  versionCheck.path = "";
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
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "nm-check-pkg-")));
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

it("图形首装按现有配置自动登记，升级不扩展，重新检测才补登", async () => {
  const a = area();
  const root = join(a.base, "新安装");
  versionCheck.path = installPath(root, a.next.version);
  mkdirSync(root);
  const ag = join(a.base, ".gemini", "config", "mcp_config.json");
  const cx = join(a.base, ".codex", "config.toml");
  mkdirSync(dirname(ag), { recursive: true });
  mkdirSync(dirname(cx));
  writeFileSync(ag, "");
  writeFileSync(join(a.source, client), "已有程序");
  writeFileSync(join(a.source, notice), "许可");
  const dialog = installer(a.source, a.next, a.base);
  const act = (...fields: string[]) => dialog(fields, new AbortController().signal);
  await act("inspect", root);
  const preview = (await act("preview", root))[1];
  expect(preview).toContain("Antigravity · 新增入口");
  expect(preview).toContain("Codex · 未找到配置");
  expect(readFileSync(ag)).toHaveLength(0);
  expect(existsSync(cx)).toBe(false);
  expect((await act("commit"))[0]).toBe("done");
  expect(readRegistration(root)?.mcp_hosts).toEqual(["antigravity"]);
  writeFileSync(cx, "# personal\n");
  await act("inspect", root);
  await expect(act("preview", root, "")).rejects.toThrow();
  expect((await act("preview", root, "1"))[1]).toContain("Codex · 未登记受管入口");
  expect((await act("rescan", root, "1"))[1]).toContain("Codex · 新增入口");
  await act("commit");
  expect(readRegistration(root)?.mcp_hosts).toEqual(["antigravity", "codex"]);
  expect(readFileSync(cx, "utf8")).toContain("# personal");
  writeFileSync(ag, "{}");
  await act("inspect", root);
  expect((await act("preview", root, "12"))[1]).toContain("入口已移除，不补登");
  await act("commit");
  expect(readRegistration(root)?.mcp_hosts).toEqual(["codex"]);
  expect(readFileSync(ag, "utf8")).toBe("{}");
});

it.each(["codex", "antigravity"] as const)(
  "升级保留仍指向旧版的个人 MCP 配置和可运行原件 %s",
  async (host) => {
    const a = area();
    const codex = host === "codex";
    const config = codex
      ? join(a.base, ".codex", "config.toml")
      : join(a.base, ".gemini", "config", "mcp_config.json");
    const personal = (command: string) =>
      codex
        ? "[mcp_servers.narrative-maestro]\ncommand = " +
          JSON.stringify(command) +
          '\nargs = ["mcp"]\nstartup_timeout_sec = 20\n'
        : JSON.stringify({
            mcpServers: { "narrative-maestro": { command, args: ["mcp"], disabled: false } }
          });
    mkdirSync(dirname(config), { recursive: true });
    const original = encode({ ...a.old, mcp_hosts: [host] });
    writeFileSync(a.record, original);
    writeFileSync(config, personal(a.old.path));
    versionCheck.path = installPath(a.root, a.next.version);
    writeFileSync(join(a.source, client), "已有程序");
    writeFileSync(join(a.source, notice), "许可");
    const dialog = installer(a.source, a.next, a.base);
    const act = (...fields: string[]) => dialog(fields, new AbortController().signal);
    const selected = codex ? "2" : "1";
    await act("inspect", a.root);
    for (const action of ["preview", "rescan"]) {
      await expect(act(action, a.root, selected)).rejects.toThrow("仍使用当前程序");
      await expect(act("commit")).rejects.toThrow();
    }
    expect(readFileSync(a.record, "utf8")).toBe(original);
    expect(readFileSync(a.old.path, "utf8")).toBe("已有程序");
    expect(readFileSync(config, "utf8")).toBe(personal(a.old.path));
    expect(existsSync(versionCheck.path)).toBe(false);

    // 预览时已改指向别处，提交前恢复对旧版的依赖，不能按旧预览清理。
    writeFileSync(config, personal("personal"));
    await act("preview", a.root, selected);
    writeFileSync(config, personal(a.old.path));
    await expect(act("commit")).rejects.toThrow("新版本未启用");
    expect(readFileSync(a.record, "utf8")).toBe(original);
    expect(readFileSync(a.old.path, "utf8")).toBe("已有程序");
    expect(readFileSync(config, "utf8")).toBe(personal(a.old.path));
    writeFileSync(config, personal("personal"));
    await act("preview", a.root, selected);
    expect((await act("commit"))[0]).toBe("done");
    expect(readRegistration(a.root)?.path).toBe(versionCheck.path);
    expect(readFileSync(config, "utf8")).toBe(personal("personal"));
  }
);

it("冲突、损坏的配置逐项跳过，不写未初始化的助手，预览后更改则拒绝提交", async () => {
  const a = area();
  const root = join(a.base, "新安装");
  versionCheck.path = installPath(root, a.next.version);
  mkdirSync(root);
  const ag = join(a.base, ".gemini", "config", "mcp_config.json");
  const cx = join(a.base, ".codex", "config.toml");
  const dialog = installer(a.source, a.next, a.base);
  const act = (...fields: string[]) => dialog(fields, new AbortController().signal);
  await act("inspect", root);
  expect((await act("preview", root))[1]?.match(/未找到配置/g)).toHaveLength(2);
  mkdirSync(dirname(ag), { recursive: true });
  mkdirSync(dirname(cx));
  writeFileSync(ag, "{");
  const personal = '[mcp_servers.narrative-maestro]\ncommand = "personal"';
  writeFileSync(cx, personal);
  const preview = (await act("preview", root))[1];
  expect(preview).toContain("Antigravity · 配置无法安全更新");
  expect(preview).toContain("Codex · 保留个人配置");
  writeFileSync(join(a.source, client), "已有程序");
  writeFileSync(join(a.source, notice), "许可");
  writeFileSync(ag, "{}");
  expect((await act("preview", root))[1]).toContain("Antigravity · 新增入口");
  writeFileSync(ag, "{ }");
  await expect(act("commit")).rejects.toThrow("新版本未启用");
  expect(readFileSync(ag, "utf8")).toBe("{ }");
  expect(readFileSync(cx, "utf8")).toBe(personal);
  expect(readRegistration(root)).toBeUndefined();
});

it("图形安装必须先核对同一目录，取消或登记变化后不能沿用原预览", async () => {
  const a = area(),
    b = area();
  const dialog = installer(a.source, a.next);
  const act = (...fields: string[]) => dialog(fields, new AbortController().signal);
  expect(await act("inspect", a.root)).toEqual(["selection", "", "", "1.0.0", "1.1.0"]);
  await expect(act("preview", b.root)).rejects.toThrow("重新核对");
  const preview = (await act("preview", a.root))[1];
  expect(preview).toContain("所有助手共用同一套工具");
  expect(preview).toContain("Antigravity · 未登记受管入口");
  expect(preview).toContain("Codex · 未登记受管入口");
  expect(preview).toContain("使用说明（Skill） · 跳过");
  expect(preview).not.toContain("跳过 MCP");
  await act("inspect", b.root);
  await expect(act("commit")).rejects.toThrow();
  expect(readRegistration(a.root)).toEqual(a.old);
  writeFileSync(b.record, encode({ ...b.old, entry: { ...b.old.entry, target: null } }));
  await expect(act("preview", b.root)).rejects.toThrow("重新核对");
});
it("图形安装预览后包不完整，仅消费一次确认并保留原登记", async () => {
  const a = area();
  const dialog = installer(a.source, a.next);
  const act = (...fields: string[]) => dialog(fields, new AbortController().signal);
  await act("inspect", a.root);
  await expect(act("preview", a.root, "21")).rejects.toThrow();
  await expect(act("preview", a.root, "", "4")).rejects.toThrow();
  await act("preview", a.root);
  await expect(act("commit")).rejects.toThrow("新版本未启用");
  await expect(act("commit")).rejects.toThrow("请选择");
  expect(readRegistration(a.root)).toEqual(a.old);
  expect(readFileSync(a.old.path, "utf8")).toBe("已有程序");
});

it("只核对用户列出的多个根，按编号保留独立登记，改写程序不接管", async () => {
  const a = area();
  const b = area();
  const messages = vi.spyOn(console, "log").mockImplementation(() => undefined);
  try {
    const answers = [a.root, b.root, "", "2"];
    expect(await chooseRoot(() => Promise.resolve(answers.shift() ?? ""))).toBe(b.root);
    expect(readRegistration(a.root)).toEqual(a.old);
    expect(readRegistration(b.root)).toEqual(b.old);
    writeFileSync(a.old.path, "改写");
    expect(() => migrationPreview(a.old)).toThrow("校验");
    const publish = vi.fn();
    expect(() => {
      commitUpgrade(plan(a.root, a.next, a.old, a.old.entry), publish);
    }).toThrow("校验");
    expect(publish).not.toHaveBeenCalled();
  } finally {
    messages.mockRestore();
  }
});

it("升级逐页列出原委托新旧待查号，预览后出现另一写入时禁止切换", () => {
  const { root, old, next } = area();
  const session = createUuidV7();
  const outstanding = createUuidV7();
  const ids = Array.from({ length: 102 }, () => createUuidV7());
  const add = (id: string) => "pending/" + digest(session) + "/" + id;
  transaction(old, (local) => {
    const row = { owner: ownerOf(old), created: 1, pending: null, closing: false, outstanding };
    local.put(session, row);
    local.put(createUuidV7(), { ...row, owner: digest("其他入口"), outstanding: createUuidV7() });
    for (const id of ids) local.put(add(id), digest(id));
  });
  const job = plan(root, next, old, old.entry);
  const publish = vi.fn();
  expect(() => {
    commitUpgrade(job, publish);
  }).toThrow(UnresolvedOperations);
  const preview = migrationPreview(old);
  expect(preview).toEqual({ sessions: 1, operations: [...ids, outstanding].sort() });
  job.reviewedOperations = preview.operations;
  const late = add(createUuidV7());
  transaction(old, (local) => {
    local.put(late, digest("迟到"));
  });
  expect(() => {
    commitUpgrade(job, publish);
  }).toThrow(UnresolvedOperations);
  expect(publish).not.toHaveBeenCalled();
  expect(readRegistration(root)).toEqual(old);
  transaction(old, (local) => {
    local.remove(late);
  });
  commitUpgrade(job, publish);
  expect(publish).toHaveBeenCalledOnce();
  expect(migrationPreview(old)).toEqual(preview);
});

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
