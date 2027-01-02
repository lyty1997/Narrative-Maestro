/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：只在临时用户目录验证官方 Skill 归属、路径、冲突和命令示例，用真实解析器核对正文。
 */

import {
  mkdtempSync,
  mkdirSync,
  rmSync,
  readFileSync,
  realpathSync,
  writeFileSync,
  existsSync,
  readdirSync,
  symlinkSync,
  linkSync,
  appendFileSync
} from "node:fs";
import { once } from "node:events";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { tmpdir } from "node:os";
import { afterEach, it, expect } from "vitest";
import { CliCommandSchema, createUuidV7 as uuid, type CliAssistant } from "@narrative-maestro/shared";
import { changeSkill, skillPath, skillState, type SkillChange } from "../../scripts/native/skill-files.ts";
import { chooseSkill, planSkills, skillView } from "../../scripts/native/skill-choice.ts";
import { officialSkill } from "../../scripts/native/skill-template.ts";
import {
  client,
  notice,
  installPath,
  digest,
  decode,
  encode,
  receipt,
  type Registration
} from "../../scripts/native/package.ts";
import { stageFile, plan } from "../../scripts/native/install.ts";
import { requireCurrent } from "../../scripts/native/files.ts";
import { parseAction } from "../../scripts/native/invocation.ts";
import { stdio } from "../../scripts/native/mcp.ts";

const homes: string[] = [];
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

function temp(assistant: CliAssistant = "antigravity") {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), "nm-官方 技能-")));
  homes.push(home);
  const root = join(home, "工具 引号'```$&");
  const row: Registration = {
    path: installPath(root, "1.0.0"),
    entry: { entry_id: uuid(), assistant, target: { kind: "local", port: 64972 } },
    package: {
      version: "1.0.0",
      platform: process.platform === "linux" ? "linux" : "win32",
      arch: "x64",
      protocol: 2,
      files: { [client]: digest("初版"), [notice]: digest("声明") }
    }
  };
  row.skill_sha256 = digest(officialSkill(row));
  const next = { ...row, path: installPath(root, "1.1.0"), package: { ...row.package, version: "1.1.0" } };
  next.skill_sha256 = digest(officialSkill(next));
  const change = (
    prior: Registration | undefined,
    target: Registration | undefined,
    answer = "取消",
    select = !prior
  ) => chooseSkill({ root, prior, next: target }, select, () => Promise.resolve(answer), home);
  const edit = (path: string, body: string) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, body);
  };
  return {
    home,
    root,
    row,
    next,
    change,
    edit,
    file: skillPath(home, assistant),
    shared: skillPath(home, "codex")
  };
}
function apply(skill: SkillChange | false | undefined, commit?: () => void) {
  if (!skill) throw new Error("未制定变更");
  changeSkill(skill, stageFile, commit);
}

it("在同一已安装入口多选、后装和移除 Skill，保留修改过的副本与原目标", async () => {
  const { home, root, row, file, shared } = temp("external_agent");
  const current = { ...row, skill_sha256: undefined };
  const job = plan(root, current.package, current, current.entry);
  expect(await planSkills(job, true, () => Promise.resolve("123"), home)).toBe(true);
  expect(job.skills).toHaveLength(3);
  for (const piece of job.skills ?? []) apply(piece);
  const next = job.next;
  if (!next) throw Error();
  expect(next.entry).toEqual(current.entry);
  expect(skillState(home, skillView(next, "antigravity"))).toBe("owned");
  expect(skillState(home, next)).toBe("owned");
  const claude = skillPath(home, "claude_code");
  expect(existsSync(claude)).toBe(true);
  appendFileSync(claude, "用户内容");
  const later = plan(root, next.package, next, next.entry);
  expect(await planSkills(later, true, () => Promise.resolve("2"), home)).toBe(true);
  for (const piece of later.skills ?? []) apply(piece);
  expect(readFileSync(claude, "utf8")).toContain("用户内容");
  expect(existsSync(file)).toBe(true);
  expect(existsSync(shared)).toBe(true);
  expect(existsSync(skillPath(home, "antigravity"))).toBe(false);
  expect(later.next?.skill_copies).toBeUndefined();
});
it.each([
  ["antigravity", ".gemini/config/skills"],
  ["codex", ".agents/skills"],
  ["claude_code", ".claude/skills"],
  ["external_agent", ".agents/skills"]
] as const)(
  "%s 生成单个官方文件，固定程序和版本，可解码中文与引号，不嵌入目标或凭据",
  async (assistant, relative) => {
    const { home, row, file, change } = temp(assistant);
    expect(file).toBe(join(home, relative, "narrative-maestro", "SKILL.md"));
    expect(await change(undefined, row, "", false)).toBeUndefined();
    expect(existsSync(file)).toBe(false);
    apply(await change(undefined, row));
    const skill = readFileSync(file, "utf8");
    expect(skill.startsWith("---\nname: narrative-maestro\ndescription: ")).toBe(true);
    const encoded = skill.split("```json\n")[1]?.split("\n")[0] ?? "";
    expect(encoded).not.toMatch(/[`$'&]/u);
    expect(JSON.parse(encoded)).toBe(row.path);
    expect(skill).toContain(row.package.files[client]);
    expect(skill).not.toContain("64972");
    expect(skill).not.toMatch(/hello_public_key|private_key|"proof"|ssh_key|localhost|127\.0\.0\.1/u);
    expect(officialSkill({ ...row, entry: { ...row.entry, target: null } }).toString()).toEqual(skill);
    expect(skillState(home, row)).toBe("owned");
    expect(skillState(home, { ...row, entry: { ...row.entry, entry_id: uuid() } })).toBe("conflict");
    for (const phrase of [
      "普通写作",
      "同名书",
      "待确认就停下",
      "不重投",
      "connect --jsonl",
      "--jsonl",
      "不自行续期",
      "当前目录不允许"
    ])
      expect(skill).toContain(phrase);
  }
);
it("只补装 Skill 时原进程可继续，换目标时保留技能并停止旧协作，旧格式仍可读取", () => {
  const { row, root } = temp();
  const previous = {
    path: row.path,
    package: row.package,
    entry: { assistant: row.entry.assistant, entry_id: row.entry.entry_id, target: row.entry.target }
  };
  const old = encode(previous);
  expect(old).not.toContain("skill_sha256");
  expect(decode(old, root)).toEqual(previous);
  mkdirSync(dirname(row.path), { recursive: true });
  writeFileSync(join(root, receipt), encode(row));
  expect(() => {
    requireCurrent(previous);
  }).not.toThrow();
  const moved = plan(root, row.package, row, { ...row.entry, target: { kind: "local", port: 3008 } }).next;
  if (!moved) throw new Error("缺少入口");
  expect(moved.skill_sha256).toBe(row.skill_sha256);
  writeFileSync(join(root, receipt), encode(moved));
  expect(() => {
    requireCurrent(row);
  }).toThrow();
  expect(() => decode(encode(row).replace(row.skill_sha256 ?? "", digest("改写")), root)).toThrow();
});
it("升级时核对安装当时的说明，不能用今天的文案猜旧版本内容", async () => {
  const { home, file, row, next, change, edit } = temp();
  const earlier = officialSkill(row).toString().replace("只在作者明确委托时使用", "仅在本人主动委托后使用");
  const installed = { ...row, skill_sha256: digest(earlier) };
  edit(file, earlier);
  expect(skillState(home, installed)).toBe("owned");
  apply(await change(installed, next));
  expect(readFileSync(file)).toEqual(officialSkill(next));
});
it("只装客户端的登记没有技能归属，遇到手动复制的同名文件也须保留", async () => {
  const { home, file, row, change, edit } = temp();
  const old = { path: row.path, entry: row.entry, package: row.package };
  edit(file, officialSkill(old).toString());
  expect(skillState(home, old)).toBe("conflict");
  expect(await change(old, undefined)).toBeUndefined();
});
it("将随包 Skill 的查书、核对、读稿与申请示例逐条送进真实 MCP 参数校验", async () => {
  const { row } = temp();
  const guide = officialSkill(row).toString().split("## 先核对本机入口")[0] ?? "";
  const project_id = uuid(),
    session_id = uuid();
  const examples = [...guide.matchAll(/`(maestro_\w+)` `(\{[^\n]*?\})`/gu)];
  const input = new PassThrough(),
    output = new PassThrough();
  const calls: unknown[] = [];
  const running = stdio(
    row.package.version,
    (tool, args) => {
      calls.push([tool, args]);
      return Promise.resolve({ error_code: "cli.grant_invalid" });
    },
    input,
    output
  );
  try {
    for (const [id, [, name, raw]] of examples.entries()) {
      const args: unknown = JSON.parse(
        (raw ?? "").replace("作品编号", project_id).replace("申请编号", session_id)
      );
      const params = {
        name,
        arguments: args,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientCapabilities": {}
        }
      };
      const answer = once(output, "data", { signal: AbortSignal.timeout(3000) });
      input.write(JSON.stringify({ jsonrpc: "2.0", id: id + 1, method: "tools/call", params }) + "\n");
      expect(String((await answer)[0]), name).toContain("cli.grant_invalid");
    }
    expect(calls).toEqual([
      ["project_list", {}],
      ["project_search", { q: "书名片段" }],
      ["project_show", { project_id }],
      ["status", { scope: "project", project_id }],
      ["context", { project_id }],
      ["request_access", { scope: "project" }],
      ["status", { session_id }]
    ]);
    expect(officialSkill(row).toString()).not.toMatch(/书目另行授权|另取新码|catalog/u);
    for (const tool of ["director_history", "director_chat", "director_reply", "submit", "receipt"])
      expect(guide).toContain("maestro_" + tool);
  } finally {
    input.end();
    await running;
    output.destroy();
  }
});
it("兼容命令按原委托或同书选择器核对详情，禁止混用且旧版不接受选择器", () => {
  const session_id = uuid(),
    project_id = uuid();
  const command = { op: "project.show", project_id };
  const parse = (selector: object) =>
    parseAction(
      JSON.stringify({ ...command, ...selector }),
      command.op,
      undefined,
      "antigravity",
      true,
      () => session_id
    );
  expect(parse({ session_id })).toEqual({ session_id, command });
  expect(parse({ scope: "project" })).toEqual({ session_id, command });
  expect(() => parse({ scope: "project", session_id })).toThrow();
  expect(() =>
    parseAction(JSON.stringify({ ...command, scope: "project" }), command.op, undefined, "antigravity")
  ).toThrow();
});
it("接话指引分清授权状态的待答编号和历史中的原问题", () => {
  const { row } = temp();
  const lines = officialSkill(row).toString().split("\n");
  const entry = (name: string) => lines.find((line) => line.startsWith(`| ${name} |`)) ?? "";
  for (const field of ["director_chat", "pending_turn_id", "conversation_revision", "basis_id"])
    expect(entry("auth status")).toContain(field);
  const history = entry("director history");
  expect(history).not.toContain("pending_turn_id");
  for (const field of ["turn_id", "expected_revision", "basis_id", "content"])
    expect(history).toContain(`pending_turn.${field}`);
  expect(entry("director reply")).toContain(row.entry.assistant);
});
it("说明里的分次 JSON 示例逐条可由安装入口解析，含多行中文原稿", () => {
  const { row } = temp();
  const id = uuid(),
    session = uuid(),
    project = uuid(),
    basis = uuid();
  const text = "我的候选行一\\n行二　";
  const commands = [
    ...officialSkill(row)
      .toString()
      .matchAll(/`(\{"op":.*?\})`/gu)
  ].map((m) => m[1] ?? "");
  expect(commands).toHaveLength(7);
  const front = commands.pop() ?? "";
  expect(CliCommandSchema.parse(JSON.parse(front))).toEqual({ op: "status" });
  expect(() => parseAction(front, "status", undefined, "antigravity")).toThrow();
  expect(CliCommandSchema.safeParse({ op: "status", session_id: session }).success).toBe(false);
  const calls = commands.map((raw) => {
    const input = raw
      .replaceAll("原委托编号", session)
      .replaceAll("单书委托编号", session)
      .replace("作品编号", project)
      .replace("新 UUIDv7", id)
      .replace("原操作号", id)
      .replace("原材料依据", basis)
      .replace("候选正文", text);
    const op = /^\{"op":"([a-z.]+)"/u.exec(input)?.[1] ?? "";
    if (op === "project.show") return parseAction(input, op, undefined, "antigravity", true);
    return parseAction(input, op, op === "submit" ? "draft" : undefined, "antigravity");
  });
  expect(calls[2]).toStrictEqual({ book: project, command: { op: "project.show", project_id: project } });
  expect(calls[4]).toMatchObject({
    session_id: session,
    command: {
      op: "submit",
      executor: "antigravity",
      kind: "draft",
      basis_id: basis,
      operation_id: id,
      text: "我的候选行一\n行二　"
    }
  });
  expect(calls[5]).toMatchObject({ session_id: session, command: { op: "receipt", operation_id: id } });
});
it("作者选择前不写文件，专属目录可与共享 Skill 共存，取消、更新、回退和卸载不改共享内容", async () => {
  const { home, row, change, edit, shared, file, next } = temp();
  edit(shared, "共享原件");
  expect(await change(undefined, row)).toBe(false);
  const preview = await change(undefined, row, "BOTH");
  expect(existsSync(file)).toBe(false);
  apply(preview);
  const upgrade = await change(row, next, "BOTH");
  expect(() => {
    apply(upgrade, () => {
      expect(skillState(home, next)).toBe("owned");
      throw new Error("模拟登记失败");
    });
  }).toThrow("模拟登记失败");
  expect(skillState(home, row)).toBe("owned");
  const user = join(dirname(file), "手记.txt");
  edit(user, "我的笔记");
  apply(await change(row, undefined));
  expect(existsSync(file)).toBe(false);
  expect(readFileSync(shared, "utf8")).toBe("共享原件");
  expect(readFileSync(user, "utf8")).toBe("我的笔记");
});
it("目标同名内容和预览后手工改写均不覆盖，卸载也保留", async () => {
  const { row, change, file, next } = temp();
  apply(await change(undefined, row));
  const approved = await change(row, next);
  appendFileSync(file, "\n个人改写");
  const custom = readFileSync(file);
  expect(() => {
    apply(approved);
  }).toThrow();
  expect(await change(row, undefined)).toBeUndefined();
  expect(await change(row, next, "取消", true)).toBe(false);
  expect(await change(row, next, "KEEP", true)).toBeUndefined();
  expect(readFileSync(file)).toEqual(custom);
});
it.each([false, true])(
  "磁盘持续拒绝写入，首次可重新安装，升级时旧文件不依赖再次写入即可恢复 %s",
  async (upgrade) => {
    const { home, row, change, file, next } = temp();
    if (upgrade) apply(await change(undefined, row));
    const job = upgrade ? await change(row, next) : await change(undefined, row);
    if (!job) throw new Error("缺少预览");
    const noSpace = () => {
      throw new Error("配额不足");
    };
    expect(() => {
      changeSkill(job, noSpace);
    }).toThrow("配额不足");
    expect(skillState(home, row)).toBe(upgrade ? "owned" : "absent");
    if (upgrade) expect(readFileSync(file)).toEqual(officialSkill(row));
    apply(job);
    expect(skillState(home, upgrade ? next : row)).toBe("owned");
  }
);
it("登记失败前用户改写新文件，不覆盖用户改动，旧原件可单独核对", async () => {
  const { row, next, change, file } = temp();
  apply(await change(undefined, row));
  const old = readFileSync(file),
    upgrade = await change(row, next);
  expect(() => {
    apply(upgrade, () => {
      writeFileSync(file, "作者刚保存的内容");
      throw new Error("登记失败");
    });
  }).toThrow("登记失败");
  expect(readFileSync(file, "utf8")).toBe("作者刚保存的内容");
  const saved = readdirSync(dirname(file)).filter((name) => name.startsWith(".maestro-"));
  expect(saved).toHaveLength(1);
  expect(readFileSync(join(dirname(file), saved[0] ?? ""))).toEqual(old);
});
it("预览后新增同名共享目录必须重新确认", async () => {
  const { row, change, file, edit, shared } = temp();
  const approved = await change(undefined, row);
  edit(shared, "他人先到");
  expect(() => {
    apply(approved);
  }).toThrow();
  expect(existsSync(file)).toBe(false);
});
it.skipIf(process.platform === "win32")(
  "预览后目录变成符号链接或文件多出硬链接，拒绝写入及删除",
  async () => {
    const { home, row, change, file } = temp();
    const approved = await change(undefined, row);
    const other = temp();
    symlinkSync(other.home, join(home, ".gemini"), "dir");
    expect(() => {
      apply(approved);
    }).toThrow();
    expect(existsSync(file)).toBe(false);
    apply(await other.change(undefined, other.row));
    const remove = await other.change(other.row, undefined);
    linkSync(other.file, join(other.home, "保留"));
    expect(() => {
      apply(remove);
    }).toThrow();
    expect(existsSync(other.file)).toBe(true);
  }
);
