/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在安装预览中逐项处理专属目录、共享同名内容和旧入口归属，留给作者确认。
 */

import { homedir } from "node:os";
import { bindSkill } from "./skill-template.ts";
import { hasSharedSkill, skillPath, skillState, type SkillChange } from "./skill-files.ts";
import type { plan } from "./install.ts";
import type { Registration } from "./package.ts";

type Assistant = Registration["entry"]["assistant"];
// Codex 和通用助手使用同一路径，每个位置仅登记一次。投影只用于说明文件，不产生新设备或委托。
export function skillView(row: Registration, assistant: Assistant): Registration {
  return {
    ...row,
    entry: { ...row.entry, assistant },
    skill_sha256: assistant === row.entry.assistant ? row.skill_sha256 : row.skill_copies?.[assistant]
  };
}
export function skillTargets(row: Registration): Assistant[] {
  return [
    "antigravity",
    row.entry.assistant === "external_agent" ? "external_agent" : "codex",
    "claude_code"
  ];
}
export async function planSkills(
  job: ReturnType<typeof plan>,
  choose: boolean,
  ask: (line: string) => Promise<string>,
  home = homedir()
) {
  const { prior, next } = job;
  const owner = next ?? prior;
  if (!owner) return false;
  const selected = choose
    ? await ask(
        "选定要保留的 Skill，可连输多个序号。1 Antigravity，2 Codex 与通用助手共享，3 Claude Code，0 全部移除。"
      )
    : undefined;
  if (selected !== undefined && !/^(0|[123]{1,3})$/u.test(selected)) return false;
  const changes: SkillChange[] = [];
  const copies: NonNullable<Registration["skill_copies"]> = {};
  const previous = prior ? skillTargets(prior) : [];
  for (const [i, host] of skillTargets(owner).entries()) {
    const old = previous[i];
    const before = prior && old ? skillView(prior, old) : undefined;
    const wanted = selected?.includes(String(i + 1)) ?? !!before?.skill_sha256;
    if (!wanted && !before?.skill_sha256) continue;
    const view = next && wanted ? skillView(next, host) : undefined;
    const change = await chooseSkill(
      { root: job.root, prior: before, next: view },
      !!selected && wanted,
      ask,
      home
    );
    if (change === false) return false;
    if (!change) continue;
    if (change.next?.skill_sha256) copies[host] = change.next.skill_sha256;
    changes.push(change);
  }
  if (next) {
    const { [next.entry.assistant]: primary, ...others } = copies;
    next.skill_sha256 = primary;
    next.skill_copies = Object.keys(others).length ? others : undefined;
  }
  job.skills = changes;
  return true;
}

// false 表示作者决定暂不安装。undefined 仅处理程序，不改技能。
export async function chooseSkill(
  job: ReturnType<typeof plan>,
  selected: boolean,
  ask: (line: string) => Promise<string>,
  home = homedir()
): Promise<SkillChange | false | undefined> {
  const { prior, next } = job;
  const previous = prior && skillState(home, prior);
  const owned = previous === "owned" ? prior : undefined;
  if (!selected && !owned) {
    if (previous === "conflict")
      console.log("同名 Skill 无法确认为本入口原件。会保留内容，请核对自定义的程序路径。");
    return;
  }
  if (owned && owned.entry.assistant !== next?.entry.assistant) {
    console.log("将移除原入口未修改的官方 Skill", skillPath(home, owned.entry.assistant));
    if (next) console.log("更换助手后如需安装对应 Skill，请再选 5。");
    return { home, prior: owned, next: undefined, keepShared: false };
  }
  if (!next) return;
  const assistant = next.entry.assistant;
  const path = skillPath(home, assistant);
  if (!owned && skillState(home, next) !== "absent") {
    console.log("同名位置已有用户内容、属于其他入口，或目录无法安全核对。不会覆盖。", path);
    return (await ask("输入 KEEP 保留同名内容并仅安装程序。其他输入取消，另行处理后再试。")) === "KEEP"
      ? undefined
      : false;
  }
  const keepShared = assistant === "antigravity" && hasSharedSkill(home);
  if (keepShared) {
    console.log("共享目录有同名 Skill 或无法核对。Antigravity 用户专属目录优先。", skillPath(home, "codex"));
    if ((await ask("输入 BOTH 保留共享内容并使用专属目录。其他输入取消，另行处理后再试。")) !== "BOTH")
      return false;
  }
  if (assistant === "codex" || assistant === "external_agent")
    console.log("这是共享技能目录。请确认该助手支持此位置，其他助手也可能看到此说明。");
  console.log("将登记官方 Skill", path);
  return { home, prior: owned, next: bindSkill(next), keepShared };
}

export function skillGuide(change: SkillChange) {
  if (!change.next) return;
  const name = change.next.entry.assistant;
  console.log("官方 Skill 已按本入口核对。请在写作机连接成功后完全退出并重开助手。");
  if (name === "antigravity")
    console.log(
      "在对话中点开技能标记核对实际文件。也可单独输入 /narrative-maestro。手动选中不能证明自动发现。"
    );
  console.log("安装完成后还要核对写作机，由本人在网页确认分享。");
}
