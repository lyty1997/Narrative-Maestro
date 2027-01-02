/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：仅在本人确认后增删所属 MCP 登记，保留其余配置，提交失败时按原件回退。
 */

import { randomUUID } from "node:crypto";
import { renameSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join, dirname, isAbsolute, relative } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { parse } from "smol-toml";
import { modify, applyEdits } from "jsonc-parser";
import { z } from "zod";
import { uniqueObject } from "../../packages/core/src/services/cli-device.ts";
import { checkedBytes, directory, inspect, sameFile } from "./files.ts";
import type { Registration } from "./package.ts";
import type { stageFile } from "./install.ts";

export const hosts = ["antigravity", "codex"] as const;
export type Host = (typeof hosts)[number];
export class HostStillUsesClient extends Error {}
const name = "narrative-maestro";
const entry = (path: string) => ({ command: path, args: ["mcp"] });
const object = z.record(z.string(), z.unknown());
const limit = 2 * 1024 * 1024;
function location(host: Host, home: string) {
  if (host === "antigravity") return join(home, ".gemini", "config", "mcp_config.json");
  return join(home, ".codex", "config.toml");
}
function config(host: Host, source: string) {
  const parsed = host === "codex" ? object.parse(parse(source)) : uniqueObject(source || "{}", object);
  const servers = parsed[host === "codex" ? "mcp_servers" : "mcpServers"];
  // TOML 返回无原型字典，转成普通记录再按全部字段比较，保留自定义项冲突检测。
  const list = servers === undefined ? {} : object.parse(servers);
  const item = list[name];
  if (item !== undefined) list[name] = object.parse(item);
  return list;
}
function block(path: string) {
  return "\n[mcp_servers.narrative-maestro]\ncommand = " + JSON.stringify(path) + '\nargs = ["mcp"]\n';
}
function decode(bytes: Buffer) {
  return new TextDecoder("utf8", { fatal: true, ignoreBOM: true }).decode(bytes);
}

export function hostState(row: Registration, host: Host, home = homedir()) {
  try {
    const path = location(host, home);
    if (!inspect(path)) return "未登记";
    const actual = config(host, decode(checkedBytes(path, limit)))[name];
    if (actual === undefined) return "未登记";
    return isDeepStrictEqual(actual, entry(row.path)) ? "路径与参数一致" : "同名配置不同";
  } catch {
    return "无法核对";
  }
}

interface Edit {
  path: string;
  before: Buffer | undefined;
  after: Buffer;
}
export type CommitHosts = (stage: typeof stageFile, commit: () => void) => void;
export function planHosts(
  prior: Registration | undefined,
  next: Registration | undefined,
  selected: readonly Host[] | "detect" | "preserve",
  home = homedir(),
  describe?: (host: Host, effect: string) => void
): CommitHosts {
  const edits: Edit[] = [];
  // 即使预览时没有要写的字段，切换登记也会让旧路径失效。提交前再核对原宿主。
  const expected = new Map<string, Buffer | undefined>();
  const managed: Host[] = [];
  const automatic = typeof selected === "string";
  function prepare(host: Host) {
    const owned = prior?.mcp_hosts?.includes(host);
    const wanted = next && (automatic ? selected === "detect" || owned : selected.includes(host));
    if (!wanted && !owned) {
      describe?.(host, "未登记受管入口");
      return;
    }
    const path = location(host, home);
    if (automatic && !inspect(path)) {
      if (owned && next) expected.set(path, undefined);
      describe?.(host, "未找到配置，已跳过");
      return;
    }
    directory(dirname(path));
    const before = inspect(path) ? checkedBytes(path, limit) : undefined;
    if (owned && next) expected.set(path, before);
    if (automatic && !before) throw new Error("配置已变化");
    // Antigravity 首次启动会留下零字节文件。只接纳确实为空的初始状态，回退时还原零字节。
    const source = before?.length ? decode(before) : host === "codex" ? "" : "{}";
    const actual = config(host, source)[name];
    if (automatic && owned && actual === undefined && selected === "preserve") {
      describe?.(host, "入口已移除，不补登");
      return;
    }
    if (actual !== undefined && (!owned || !prior || !isDeepStrictEqual(actual, entry(prior.path)))) {
      console.error(host, "同名 MCP 已存在或已修改，保留用户配置。");
      // 用户只增加超时等参数时，不能丢弃归属再删除仍被引用的程序。
      // 仅比较路径，不打开用户配置中给出的命令或解析外部链接。
      if (owned && prior && next) {
        const command = object.parse(actual)["command"];
        if (typeof command === "string" && isAbsolute(command) && relative(prior.path, command) === "") {
          if (prior.path !== next.path) throw new HostStillUsesClient("个人 MCP 配置仍引用原程序");
          // 同版补装或取消登记都保留这份个人配置。下次升级仍须核对它对原程序的依赖。
          managed.push(host);
        }
      }
      if (wanted && !automatic) throw new Error("同名 MCP 冲突");
      describe?.(host, "保留个人配置");
      return;
    }
    const replacement = wanted ? entry(next.path) : undefined;
    if (isDeepStrictEqual(actual, replacement)) {
      if (wanted) managed.push(host);
      describe?.(host, wanted ? "保留入口" : "未登记受管入口");
      return;
    }
    let result: string;
    if (host === "codex") {
      const old = actual !== undefined && prior ? block(prior.path) : "";
      // 只替换安装器写入的完整段，用户注释和重排过的段留给本人处理。
      if (old && source.split(old).length !== 2) throw new Error("Codex 段已修改");
      result = (old ? source.replace(old, "") : source) + (wanted ? block(next.path) : "");
    } else {
      result = applyEdits(source, modify(source, ["mcpServers", name], replacement, {}));
    }
    const after = Buffer.from(result);
    if (after.length > limit || !isDeepStrictEqual(config(host, result)[name], replacement))
      throw new Error("无法核对登记");
    if (wanted) managed.push(host);
    describe?.(host, !wanted ? "移除入口" : actual === undefined ? "新增入口" : "更新入口");
    console.log(host, path, wanted ? "将登记 " + next.path + " mcp" : "将移除所属 MCP");
    edits.push({ path, before, after });
    expected.set(path, after);
  }
  for (const host of hosts) {
    try {
      prepare(host);
    } catch (error) {
      // 已受管配置无法核实时保留旧版本，避免清理仍被引用的程序。
      if (!automatic || prior?.mcp_hosts?.includes(host)) throw error;
      describe?.(host, "配置无法安全更新，已跳过");
    }
  }
  if (next) next.mcp_hosts = managed.length ? managed : undefined;
  return (stage, commit) => {
    const applied: Edit[] = [];
    try {
      for (const edit of edits) {
        replace(edit.path, edit.before, edit.after, stage);
        applied.push(edit);
      }
      for (const [path, bytes] of expected) {
        if (bytes ? !checkedBytes(path, limit).equals(bytes) : inspect(path))
          throw new Error("宿主配置已变化");
      }
      commit();
    } catch (cause) {
      for (const edit of applied.reverse()) {
        try {
          replace(edit.path, edit.after, edit.before, stage);
        } catch {
          console.error("宿主配置变化，未覆盖，请核对", edit.path);
        }
      }
      throw cause;
    }
  };
}
function replace(
  path: string,
  before: Buffer | undefined,
  after: Buffer | undefined,
  stage: typeof stageFile
) {
  directory(dirname(path));
  const current = () => (before ? checkedBytes(path, limit).equals(before) : !inspect(path));
  if (!current()) throw new Error("宿主配置已变化");
  if (!after) {
    unlinkSync(path);
    return;
  }
  if (!before) {
    stage(path, after, 0o600);
    return;
  }
  const temp = path + ".maestro-" + randomUUID();
  stage(temp, after, 0o600);
  const info = inspect(temp);
  if (!info) throw new Error("缺少暂存文件");
  try {
    if (!checkedBytes(temp, limit).equals(after) || !sameFile(info, inspect(temp)) || !current())
      throw new Error("配置预览已变化");
    renameSync(temp, path);
  } catch (cause) {
    if (sameFile(info, inspect(temp))) unlinkSync(temp);
    throw cause;
  }
}
