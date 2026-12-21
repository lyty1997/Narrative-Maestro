/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：按本机用户和固定宿主路径管理官方 Skill，只更新本入口原样生成的内容。
 */

import { randomUUID } from "node:crypto";
import { linkSync, mkdirSync, renameSync, rmdirSync, unlinkSync, type Stats } from "node:fs";
import { join } from "node:path";
import type { CliAssistant } from "@narrative-maestro/shared";
import { checkedBytes, directory, inspect, sameFile } from "./files.ts";
import { officialSkill, matchesSkill } from "./skill-template.ts";
import type { Registration } from "./package.ts";
import type { stageFile } from "./install.ts";

function levels(assistant: CliAssistant) {
  if (assistant === "antigravity") return [".gemini", "config", "skills"];
  if (assistant === "claude_code") return [".claude", "skills"];
  return [".agents", "skills"];
}
const name = "narrative-maestro";
const file = "SKILL.md";

export function skillPath(home: string, assistant: CliAssistant) {
  return join(home, ...levels(assistant), name, file);
}
// 每一层独立检查，不沿链接查用户文档，也不扫描工作区或其他技能。
function folder(home: string, assistant: CliAssistant, create = false) {
  let here = directory(home);
  for (const level of [...levels(assistant), name]) {
    const next = join(here, level);
    if (create && level === name) {
      // 预览时不存在的最后一层必须独占创建，不能接手同时新增的目录。
      mkdirSync(next, { mode: 0o700 });
    } else if (!inspect(next)) {
      if (!create) return;
      mkdirSync(next, { mode: 0o700 });
    }
    here = directory(next);
  }
  return here;
}
export function hasSharedSkill(home: string) {
  try {
    return !!folder(home, "codex");
  } catch {
    return true;
  }
}

export function skillState(home: string, row: Registration): "owned" | "absent" | "conflict" {
  try {
    const dir = folder(home, row.entry.assistant);
    if (!dir) return "absent";
    // 必须是本入口和版本原来生成的完整内容，不能只凭文件名、末行或用户可编辑的摘要处置文件。
    return matchesSkill(row, checkedBytes(join(dir, file))) ? "owned" : "conflict";
  } catch {
    return "conflict";
  }
}

export interface SkillChange {
  readonly home: string;
  readonly prior: Registration | undefined;
  readonly next: Registration | undefined;
  readonly keepShared: boolean;
}

function exact(path: string, info: Stats, row: Registration) {
  if (
    !sameFile(info, inspect(path)) ||
    !matchesSkill(row, checkedBytes(path)) ||
    !sameFile(info, inspect(path))
  )
    throw new Error("原技能有变化");
}
function removeEmpty(dir: string) {
  try {
    directory(dir);
    rmdirSync(dir);
  } catch {
    // 目录内可能还有用户的其他文件。
    return;
  }
}
function warn() {
  console.error("官方 Skill 清理或恢复未完成。已保留文件，请核对技能目录和 .maestro- 开头的备份。");
}

// 更换登记期间把旧文件保留在同一目录，回滚不再依赖磁盘还能写第二份副本。
export function changeSkill(
  change: SkillChange,
  stage: typeof stageFile,
  commit: () => void = () => undefined
): void {
  const { home, prior, next, keepShared } = change;
  if (next?.entry.assistant === "antigravity" && !keepShared && hasSharedSkill(home))
    throw new Error("共享技能已变化");
  const owner = prior ?? next;
  if (!owner || (next && next.entry.assistant !== owner.entry.assistant)) throw new Error("技能预览不符");
  const dir = folder(home, owner.entry.assistant, !prior);
  if (!dir) throw new Error("未找到技能目录");
  const path = join(dir, file);
  const backup = join(dir, ".maestro-" + randomUUID());
  let saved: Stats | undefined;
  let added: Stats | undefined;
  try {
    if (prior) {
      const old = inspect(path);
      if (!old) throw new Error("原技能不在");
      exact(path, old, prior);
      renameSync(path, backup);
      saved = old;
      exact(backup, old, prior);
    }
    if (next) {
      stage(path, officialSkill(next), 0o600);
      added = inspect(path);
      if (!added) throw new Error("新技能不存在");
      exact(path, added, next);
    }
    commit();
  } catch (cause) {
    try {
      if (added && next) {
        exact(path, added, next);
        unlinkSync(path);
      }
      if (saved && prior) {
        exact(backup, saved, prior);
        // 若目标已被人重新创建，拒绝覆盖，保留原件备份。
        linkSync(backup, path);
        unlinkSync(backup);
      }
      if (!prior) removeEmpty(dir);
    } catch {
      warn();
    }
    throw cause;
  }
  if (saved && prior) {
    try {
      exact(backup, saved, prior);
      unlinkSync(backup);
    } catch {
      warn();
    }
  }
  if (!next) removeEmpty(dir);
}
