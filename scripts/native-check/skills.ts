/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在临时用户目录运行两个真实发行包，核对独立 Skill 归属、升级、卸载和缺少连接。
 */

import { join, dirname } from "node:path";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import assert from "node:assert/strict";
import { readRegistration } from "../native/files.ts";
import { client, setup } from "../native/package.ts";
import { officialSkill } from "../native/skill-template.ts";
import { skillPath } from "../native/skill-files.ts";
import { clean, runChild } from "./process.ts";

// 只核对发行包和隔离文件。宿主加载和自然语言命中由真实客户端另行验收。
export async function skillTrials(cwd: string, first: string, second: string) {
  const home = join(cwd, "技能 专属用户"),
    root = join(home, "已安装 工具");
  const env = clean(home);
  const file = skillPath(home, "antigravity"),
    shared = skillPath(home, "codex");
  const workspace = skillPath(cwd, "codex");
  const personal = "用户保留的同名内容";
  mkdirSync(dirname(shared), { recursive: true });
  mkdirSync(dirname(workspace), { recursive: true });
  writeFileSync(shared, personal, { flag: "wx" });
  writeFileSync(workspace, "工作区副本", { flag: "wx" });
  assert.ok(existsSync(join(cwd, client)));
  const install = (dir: string, answers: string[]) =>
    runChild({ cwd, env, exe: join(dir, setup), input: answers.join("\r\n") + "\r\n" });
  const args = ["5", root, "2", "", "1"];
  await install(first, [...args, "取消"]);
  assert.ok(!existsSync(file) && !existsSync(root));
  await install(first, [...args, "BOTH", "NO"]);
  assert.ok(!existsSync(file) && !existsSync(root));
  const applied = await install(first, [...args, "BOTH", "YES"]);
  assert.ok(applied.includes("重开助手") && applied.includes("/narrative-maestro"));
  const check = async () => {
    const row = readRegistration(root);
    assert.ok(row?.entry.assistant === "antigravity" && !row.entry.target);
    const raw = readFileSync(file);
    assert.ok(raw.equals(officialSkill(row)));
    const read = (args: string[], input?: string, status = 0) =>
      runChild({ cwd, env, exe: row.path, args, ...(input && { input }), status });
    const doctor = await read(["doctor"]);
    assert.ok(doctor.includes("官方 Skill 文件与登记入口一致") && doctor.includes("尚未指定写作机"));
    assert.deepEqual(JSON.parse(await read(["remote", "list", "--jsonl"], '{"op":"remote.list"}\n')), {
      items: []
    });
    assert.deepEqual(JSON.parse(await read(["auth", "login", "--jsonl"], '{"op":"pair.begin"}\n', 2)), {
      error_code: "cli.grant_invalid"
    });
    return row;
  };
  const old = await check();
  await install(second, ["1", root, "BOTH", "YES"]);
  const upgraded = await check();
  assert.equal(upgraded.entry.entry_id, old.entry.entry_id);
  assert.notEqual(upgraded.path, old.path);
  assert.ok(!existsSync(old.path));
  await install(second, ["3", root, "YES"]);
  assert.ok(!existsSync(file) && !existsSync(upgraded.path));
  await install(second, [...args, "BOTH", "YES"]);
  appendFileSync(file, "\n个人补充");
  const edited = readFileSync(file);
  await install(second, ["3", root, "YES"]);
  assert.ok(!readRegistration(root) && readFileSync(file).equals(edited));
  await install(second, [...args, "KEEP", "YES"]);
  const again = readRegistration(root);
  assert.ok(again);
  assert.ok((await runChild({ cwd, env, exe: again.path, args: ["doctor"] })).includes("同名 Skill"));
  await install(second, ["3", root, "YES"]);
  assert.ok(readFileSync(file).equals(edited));
  assert.equal(readFileSync(shared, "utf8"), personal);
  assert.equal(readFileSync(workspace, "utf8"), "工作区副本");
  assert.ok(!existsSync(join(cwd, "seen")));
  console.log("原生 Skill 安装、共享冲突、工作区同名、缺连接、升级、保留自定义和卸载通过，未启动助手");
}
