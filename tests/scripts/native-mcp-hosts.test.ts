/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：用临时用户目录校验两种宿主登记、回退、并发修改与卸载保护。
 */

import { it, expect } from "vitest";
import { dirname, join } from "node:path";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { hostState, hosts, planHosts } from "../../scripts/native/mcp-hosts.ts";
import { stageFile } from "../../scripts/native/install.ts";
import type { Registration } from "../../scripts/native/package.ts";
it("两个宿主共享一个带空格的中文路径，失败回退、更新及移除均保留用户配置", () => {
  const home = mkdtempSync(join(tmpdir(), "nm-mcp-"));
  try {
    const a = join(home, ".gemini", "config", "mcp_config.json"),
      c = join(home, ".codex", "config.toml");
    mkdirSync(join(home, ".gemini", "config"), { recursive: true });
    mkdirSync(join(home, ".codex"));
    const oldA = '{"mcpServers":{"user":{"command":"keep"}}}',
      oldC = "# before\n[other]\nvalue = 1\n";
    writeFileSync(a, oldA);
    writeFileSync(c, oldC);
    const row = { path: join(home, "小说 1", "narrative-maestro.exe") } as Registration;
    const noop = () => undefined;
    writeFileSync(a, "");
    const blank = planHosts(undefined, row, hosts, home);
    expect(() => {
      blank(stageFile, () => {
        throw Error("stop");
      });
    }).toThrow("stop");
    expect(readFileSync(a)).toHaveLength(0);
    writeFileSync(a, oldA);
    const first = planHosts(undefined, row, hosts, home);
    expect(() => {
      first(stageFile, () => {
        throw Error("cancel");
      });
    }).toThrow("cancel");
    expect(readFileSync(a, "utf8")).toBe(oldA);
    expect(readFileSync(c, "utf8")).toBe(oldC);
    first(stageFile, noop);
    for (const host of hosts) expect(hostState(row, host, home)).toBe("路径与参数一致");
    expect(() => planHosts(undefined, row, hosts, home)).toThrow("冲突");
    const next = { path: join(home, "新版", "narrative-maestro.exe") } as Registration;
    const update = planHosts(row, next, hosts, home);
    writeFileSync(c, readFileSync(c, "utf8") + "# later\n");
    expect(() => {
      update(stageFile, noop);
    }).toThrow("变化");
    expect(hostState(row, "antigravity", home)).toBe("路径与参数一致");
    planHosts(row, next, hosts, home)(stageFile, noop);
    for (const host of hosts) expect(hostState(next, host, home)).toBe("路径与参数一致");
    const solo = { path: next.path } as Registration;
    const effects: string[] = [];
    const unchanged = readFileSync(c);
    planHosts(next, solo, ["codex"], home, (h, action) => effects.push(h + action))(stageFile, noop);
    expect(effects).toEqual(["antigravity移除入口", "codex保留入口"]);
    expect(solo.mcp_hosts).toEqual(["codex"]);
    expect(readFileSync(c)).toEqual(unchanged);
    expect(hostState(solo, "antigravity", home)).toBe("未登记");
    // 只改启动路径也必须判为冲突，取消登记保留个人修改。
    writeFileSync(c, readFileSync(c, "utf8").replace("narrative-maestro.exe", "personal.exe"));
    expect(hostState(solo, "codex", home)).toBe("同名配置不同");
    expect(() => planHosts(solo, { ...solo }, ["codex"], home)).toThrow("冲突");
    const customized = Buffer.concat([unchanged, Buffer.from("\nstartup_timeout_sec = 20\n")]);
    writeFileSync(c, customized);
    const maintenance = { ...solo };
    planHosts(solo, maintenance, "preserve", home)(stageFile, noop);
    expect(maintenance.mcp_hosts).toEqual(["codex"]);
    expect(readFileSync(c)).toEqual(customized);
    expect(() => planHosts(maintenance, { ...row }, "preserve", home)).toThrow("仍引用原程序");
    writeFileSync(c, readFileSync(c, "utf8").replace("narrative-maestro.exe", "personal.exe"));
    planHosts(solo, undefined, [], home)(stageFile, noop);
    expect(readFileSync(c, "utf8")).toContain("personal.exe");
    writeFileSync(c, unchanged);
    const agOnly = { path: next.path } as Registration;
    planHosts(solo, agOnly, ["antigravity"], home)(stageFile, noop);
    expect(agOnly.mcp_hosts).toEqual(["antigravity"]);
    expect(hostState(agOnly, "codex", home)).toBe("未登记");
    planHosts(agOnly, undefined, [], home)(stageFile, noop);
    expect(JSON.parse(readFileSync(a, "utf8"))).toEqual(JSON.parse(oldA));
    expect(readFileSync(c, "utf8")).toBe(oldC + "# later\n");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

it.each(hosts)("取消登记后仍保护自定义入口依赖的旧程序 %s", (host) => {
  const home = mkdtempSync(join(tmpdir(), "nm-mcp-custom-"));
  try {
    const config =
      host === "codex"
        ? join(home, ".codex", "config.toml")
        : join(home, ".gemini", "config", "mcp_config.json");
    mkdirSync(dirname(config), { recursive: true });
    const old = { path: join(home, "旧版", "narrative-maestro.exe") } as Registration;
    const next = { path: join(home, "新版", "narrative-maestro.exe") } as Registration;
    const commit = () => undefined;
    planHosts(undefined, old, [host], home)(stageFile, commit);
    const original = readFileSync(config, "utf8");
    const custom =
      host === "codex"
        ? original + "startup_timeout_sec = 20\n"
        : original.replace('"command"', '"disabled":false,"command"');
    writeFileSync(config, custom);
    const cancelled = { ...old };
    planHosts(old, cancelled, [], home)(stageFile, commit);
    expect(readFileSync(config, "utf8")).toBe(custom);
    expect(() => planHosts(cancelled, next, "preserve", home)).toThrow("仍引用原程序");
    const maintenance = { ...cancelled };
    planHosts(cancelled, maintenance, "preserve", home)(stageFile, commit);
    expect(maintenance.mcp_hosts).toEqual([host]);
    expect(() => planHosts(maintenance, next, "detect", home)).toThrow("仍引用原程序");
    expect(readFileSync(config, "utf8")).toBe(custom);

    const personal = custom.replace("narrative-maestro.exe", "personal.exe");
    writeFileSync(config, personal);
    planHosts(maintenance, next, "preserve", home)(stageFile, commit);
    expect(next.mcp_hosts).toBeUndefined();
    expect(readFileSync(config, "utf8")).toBe(personal);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
