/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：用真实 SQLite 和临时文件验证专用桌面只能清退卸载前登记的空会话索引。
 */
import { afterEach, expect, it } from "vitest";
import {
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { captureSessions } from "../../scripts/cross-machine/session-cleanup.ts";
import { inIndex } from "../../scripts/native/cache.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture(layout: "absent" | "checks" | "both" = "both") {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "nm-session-clean-")));
  roots.push(root);
  const dir = join(root, ".maestro-sessions");
  const index = join(dir, "checks");
  const owner = join(dir, "owner");
  if (layout !== "absent") {
    mkdirSync(dir, { mode: 0o700 });
    inIndex(index, (local) => local.sessions());
    if (layout === "both") writeFileSync(owner, "", { flag: "wx", mode: 0o600 });
  }
  return { root, dir, index, owner, capture: () => captureSessions(root, () => false) };
}

it.each(["absent", "checks", "both"] as const)("按卸载前清单清退空索引 %s", (layout) => {
  const { root, capture } = fixture(layout);
  const state = capture();
  expect(state.present).toBe(layout !== "absent");
  state.remove();
  expect(readdirSync(root)).toEqual([]);
});

it("陌生文件在卸载前后都阻止清退", () => {
  const { capture, dir } = fixture();
  const state = capture();
  writeFileSync(join(dir, "other"), "");
  expect(capture).toThrow();
  expect(state.remove).toThrow();
  expect(readdirSync(dir).sort()).toEqual(["checks", "other", "owner"]);
});

it("拒绝卸载中新建目录、新建锁或移走旧锁", () => {
  const none = fixture("absent");
  const old = fixture("checks");
  const current = fixture();
  const snapshots = [none, old, current].map((item) => item.capture());
  mkdirSync(none.dir);
  writeFileSync(old.owner, "");
  renameSync(current.owner, join(current.root, "retained"));
  for (const state of snapshots) expect(state.remove).toThrow();
  expect(existsSync(none.dir) && existsSync(old.index) && existsSync(current.index)).toBe(true);
});

it.each(["checks", "owner"] as const)("拒绝同内容替换且保留全部文件 %s", (name) => {
  const { capture, root, dir } = fixture();
  const state = capture();
  const file = join(dir, name);
  const prior = join(root, "prior");
  renameSync(file, prior);
  copyFileSync(prior, file);
  expect(state.remove).toThrow();
  expect(readdirSync(dir).sort()).toEqual(["checks", "owner"]);
});

it("拒绝目录替换或多链接文件", () => {
  const { capture, root, dir, owner } = fixture();
  const state = capture();
  const prior = join(root, "prior");
  renameSync(dir, prior);
  mkdirSync(dir);
  for (const name of ["checks", "owner"]) renameSync(join(prior, name), join(dir, name));
  expect(state.remove).toThrow();
  linkSync(owner, join(root, "copy"));
  expect(capture).toThrow();
  expect(readdirSync(dir).sort()).toEqual(["checks", "owner"]);
});

it("拒绝用业务数据库替换空锁，允许卸载器原位清空原索引", () => {
  const { capture, owner, dir } = fixture();
  inIndex(owner, (local) => local.sessions());
  expect(capture).toThrow();
  expect(readdirSync(dir).sort()).toEqual(["checks", "owner"]);

  const valid = fixture();
  inIndex(valid.index, (local) => {
    local.put("pending", {});
  });
  const state = valid.capture();
  inIndex(valid.index, (local) => {
    local.remove("pending");
  });
  state.remove();
  expect(existsSync(valid.dir)).toBe(false);
});

it("索引未空或仍在创建时保留现场", () => {
  const { root, dir, index } = fixture();
  let busy = false;
  const capture = () => captureSessions(root, () => busy);
  const state = capture();
  busy = true;
  expect(capture).toThrow();
  expect(state.remove).toThrow();
  busy = false;
  inIndex(index, (local) => {
    local.put("pending", { pending: true });
  });
  expect(state.remove).toThrow();
  expect(readdirSync(dir).sort()).toEqual(["checks", "owner"]);
});
