/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：复用安装事务进行图形预览、升级、后装和卸载。提交只接受当前窗口最后一次核对的计划。
 */

import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { dirname } from "node:path";
import { createUuidV7 } from "@narrative-maestro/shared";
import { apply, plan, migrationPreview } from "./install.ts";
import { hosts, planHosts, hostState, HostStillUsesClient } from "./mcp-hosts.ts";
import { skillTargets, skillView, planSkills } from "./skill-choice.ts";
import { localPath, readRegistration, installed } from "./files.ts";
import { previewCommandPath } from "./command-path.ts";
import { desktop, DisplayError, type DesktopAction } from "./desktop.ts";
import { encode, type Manifest, type Registration } from "./package.ts";

function selection(row?: Registration) {
  return [
    hosts.map((h, i) => (row?.mcp_hosts?.includes(h) ? String(i + 1) : "")).join(""),
    row
      ? skillTargets(row)
          .map((h, i) => (skillView(row, h).skill_sha256 ? String(i + 1) : ""))
          .join("")
      : ""
  ];
}

export function installer(source: string, release: Manifest, home = homedir()): DesktopAction {
  let commit: (() => string[]) | undefined;
  let inspected: string | undefined;
  let installedPath: string | undefined;
  return async ([op, path, mcps = "", skills = "", update = ""], signal) => {
    const pending = commit;
    commit = undefined;
    if (op === "commit" && pending) return pending();
    if (op === "start" && installedPath) {
      const current = installed(installedPath);
      if (current.package.version !== release.version) throw Error();
      const child = spawn(current.path, [], {
        cwd: dirname(current.path),
        windowsHide: true,
        stdio: "ignore",
        shell: false,
        detached: true
      });
      await new Promise<void>((resolve, reject) => {
        child.once("error", reject);
        child.once("spawn", resolve);
      });
      child.unref();
      return ["started"];
    }
    if (!path) throw new DisplayError("请选择专用安装目录。");
    const root = localPath(path);
    const prior = readRegistration(root);
    const state = JSON.stringify([root, prior ? encode(prior) : null]);
    if (op === "inspect") {
      inspected = state;
      return ["selection", ...selection(prior), prior?.package.version ?? "", release.version];
    }
    if (state !== inspected) throw new DisplayError("目录或登记已变更，请重新核对目录。");
    const remove = op === "remove";
    const rescan = op === "rescan" && !!prior;
    if ((!remove && !rescan && op !== "preview") || mcps !== selection(prior)[0] || !/^1?2?3?$/u.test(skills))
      throw Error();
    const entry = prior?.entry ?? {
      assistant: "external_agent" as const,
      entry_id: createUuidV7(),
      target: null
    };
    const job = plan(root, release, prior, remove ? undefined : entry);
    const notes = [
      remove
        ? "卸载当前程序，保留个人文件。"
        : prior
          ? "更新已登记的程序和选项，保留写作机连接。"
          : "安装到当前用户的专用目录。",
      root
    ];
    if (prior && prior.path !== job.next?.path && migrationPreview(prior).operations.length)
      throw new DisplayError("仍有结果未明的写入，请先核对原操作。已保留当前版本。");
    const changes: string[] = [];
    const label = (host: string) => (host === "codex" ? "Codex" : "Antigravity");
    try {
      const mode = remove ? [] : !prior || rescan ? "detect" : "preserve";
      job.hosts = planHosts(prior, job.next, mode, home, (host, effect) => {
        changes.push(label(host) + " · " + effect);
      });
    } catch (error) {
      const host = hosts[changes.length];
      if (host && error instanceof HostStillUsesClient)
        throw new DisplayError(
          label(host) + " 的 MCP 配置已自定义，仍使用当前程序。请先核对该入口再升级。已保留原安装和个人配置。"
        );
      throw new DisplayError(
        "无法核对 " + (host ? label(host) : "助手") + " 的原配置。请检查配置文件和权限，已保留原安装。"
      );
    }
    const selected = job.next?.mcp_hosts ?? [];
    if (!remove) notes.push("Narrative Maestro MCP · 所有助手共用同一套工具");
    notes.push(...changes);
    const ok = await planSkills(
      job,
      !remove,
      async (prompt) => {
        await Promise.resolve();
        if (prompt.startsWith("选定")) return skills || "0";
        if (prompt.includes("KEEP")) {
          notes.push("有同名 Skill，将保留用户内容并跳过该项。");
          return "KEEP";
        }
        if (prompt.includes("BOTH")) {
          notes.push("保留共享 Skill，Antigravity 优先使用专属目录。");
          return "BOTH";
        }
        return "";
      },
      home
    );
    if (!ok) throw Error();
    const actual = selection(job.next)[1] ?? "";
    if (!remove)
      notes.push(
        "使用说明（Skill） · " +
          (["Antigravity", "Codex / 通用", "Claude Code"]
            .filter((_, i) => actual.includes(String(i + 1)))
            .join("、") || "跳过")
      );
    notes.push("仅变更所列受管项。移除入口不会撤销作品授权，已启动的助手可能仍可使用。");
    const changePath = update === "1" ? previewCommandPath(prior, job.next, true) : undefined;
    if (changePath) notes.push("尝试同步当前用户的命令路径。");
    signal.throwIfAborted();
    commit = () => {
      try {
        apply(job, source);
      } catch {
        let original = prior ?? job.next;
        let outcome = "登记未核实";
        try {
          const current = readRegistration(root);
          if (current) original = current;
          if (JSON.stringify(current) === JSON.stringify(prior)) {
            outcome = remove ? "原登记仍在" : "新版本未启用";
          } else if (current?.path === job.next?.path) {
            outcome = current ? "新登记已写入" : "登记已移除";
          }
        } catch {
          // 文件不可读时不能宣称已回退。
        }
        const states = hosts.map((h) =>
          original && (selected.includes(h) || prior?.mcp_hosts?.includes(h))
            ? label(h) + " · " + hostState(original, h, home)
            : label(h) + " · 未操作"
        );
        throw new DisplayError(outcome + "。请重新核对目录与入口。" + states.join("，"));
      }
      const pathOk = changePath?.();
      inspected = undefined;
      installedPath = job.next?.path;
      const report = hosts.map((h, i) => {
        const row = job.next ?? prior;
        const change = changes[i] ?? label(h);
        if (!row || (!selected.includes(h) && !prior?.mcp_hosts?.includes(h))) return change;
        const state = hostState(row, h, home);
        if (selected.includes(h)) return change + " · " + state;
        return state === "未登记" || state === "同名配置不同" ? change : label(h) + " · 请核对原入口";
      });
      if (!job.next) return ["removed", report.join("\n")];
      if (!selected.length) report.push("MCP 已随客户端安装。");
      if (pathOk === false) report.push("命令路径未核实，请使用已安装程序的完整路径。");
      return ["done", job.next.path, report.join("\n")];
    };
    return ["review", notes.join("\n")];
  };
}
export async function visualInstall(source: string, release: Manifest) {
  return desktop("setup", installer(source, release));
}
