// @vitest-environment jsdom

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证项目入口只枚举本人范围，逐章授权后在原锁内清理到期备份。
 */

import { act, render, screen, waitFor } from "@testing-library/react";
import { createElement } from "react";
import { describe, expect, it, vi } from "vitest";
import { getDefaultAuthEpochCoordinator } from "../../apps/web/src/api/browser-auth-epoch-platform.ts";
import {
  collectProjectBackups,
  ProjectBackups
} from "../../apps/web/src/features/chapters/project-backups.tsx";
import { localChapterIds } from "../../apps/web/src/features/editor/local-drafts.ts";
import { installChapterLocks, delayedRead } from "../helpers/browser-chapter-locks.ts";
import { setupChapterBrowser } from "../helpers/chapter-workspace.ts";
import { editorAuth, seedLocal, savedLocal, storageKey } from "../helpers/editor-session.ts";
import { partition, userSession } from "../helpers/local-drafts.ts";
import { CHAPTER, PROJECT, EVENT, RULE, TASK, OTHER, writerReviewed } from "../helpers/writer-fixture.ts";
import { writerFailure, writerJson } from "../helpers/writer-stream.ts";
import { info } from "../helpers/revert.ts";

vi.mock("../../apps/web/src/features/auth/provider.tsx", () => ({ useAuthSession: () => editorAuth }));
setupChapterBrowser();
const keep = "另一代工作稿";
const week = 7 * 86400000;
const now = 1800000000000;

async function fixture(options: { age?: number; old?: boolean; empty?: boolean } = {}) {
  await getDefaultAuthEpochCoordinator().start();
  vi.spyOn(Date, "now").mockReturnValue(now);
  seedLocal(options.empty ? null : keep, true, options.old);
  const initial = savedLocal();
  if (!initial?.backup) throw new Error("缺少发布备份");
  const backup = { ...initial.backup, last_synced_at: now - (options.age ?? week + 1) };
  const raw = JSON.stringify({ ...initial, backup });
  localStorage.setItem(storageKey, raw);
  const locks = installChapterLocks();
  const serve = vi.fn<(path: string) => Response | Promise<Response>>(() => writerJson(writerReviewed()));
  vi.stubGlobal("fetch", serve);
  const abort = new AbortController();
  const collect = () => collectProjectBackups(userSession, PROJECT, abort.signal);
  return { locks, serve, collect, abort, raw, initial };
}

describe("#214 项目进入检查", () => {
  it("其它账号、租户、项目、格式甚至相似前缀都不读取正文", async () => {
    const t = await fixture();
    const others = [
      storageKey.replace(PROJECT, RULE),
      storageKey.replace(TASK, RULE),
      storageKey.replace(OTHER, EVENT),
      storageKey + ":old",
      "nm:drafts:" + CHAPTER,
      storageKey.replace(CHAPTER, "?")
    ];
    for (const key of others) localStorage.setItem(key, "未知正文");
    const reads = vi.spyOn(Storage.prototype, "getItem");
    expect(localChapterIds(partition, localStorage)).toEqual([CHAPTER]);
    expect(await t.collect()).toBe(true);
    for (const key of others) expect(reads).not.toHaveBeenCalledWith(key);
    expect(t.serve.mock.calls.map((c) => c[0])).toEqual([info]);
    expect(savedLocal()?.working).toEqual(t.initial.working);
    expect(savedLocal()?.backup).toBeNull();
    expect(t.locks.claims).toHaveLength(1);
    expect(t.locks.held.size).toBe(0);
  });
  it.each([0, -1, week - 1, week])("未超过七天 %s 不申请写锁", async (age) => {
    const t = await fixture({ age });
    expect(await t.collect()).toBe(true);
    expect(localStorage.getItem(storageKey)).toBe(t.raw);
    expect(t.locks.claims).toEqual([]);
  });
  it("没有工作稿时只删除超时的本章记录", async () => {
    const t = await fixture({ empty: true });
    expect(await t.collect()).toBe(true);
    expect(localStorage.getItem(storageKey)).toBeNull();
  });
  it.each(["busy", "disabled", "old", "corrupt", "foreign"] as const)("保留 %s", async (mode) => {
    const t = await fixture({ old: mode === "old" });
    if (mode === "busy" || mode === "disabled") t.locks.state[mode] = true;
    if (mode === "corrupt") localStorage.setItem(storageKey, "{");
    if (mode === "foreign")
      localStorage.setItem(storageKey, JSON.stringify({ ...savedLocal(), tenant_id: EVENT }));
    const before = localStorage.getItem(storageKey);
    expect(await t.collect()).toBe(mode !== "disabled");
    expect(localStorage.getItem(storageKey)).toBe(before);
    expect(t.locks.held.size).toBe(0);
  });
  it.each([403, 404, 503, "project"] as const)("工作区无权或无法确认章节 %s 时不读本地正文", async (mode) => {
    const t = await fixture();
    t.serve.mockImplementation(() =>
      mode === "project"
        ? writerJson(writerReviewed({ project_id: EVENT }))
        : writerFailure("chapter.not_found", mode)
    );
    const read = vi.spyOn(Storage.prototype, "getItem");
    expect(await t.collect()).toBe(mode !== 503);
    expect(read).not.toHaveBeenCalledWith(storageKey);
    expect(t.locks.claims).toEqual([]);
    expect(localStorage.getItem(storageKey)).toBe(t.raw);
  });
  it("离开项目后授权迟到不启动清理", async () => {
    const t = await fixture();
    const pending = delayedRead<Response>();
    t.serve.mockImplementation(() => pending.promise);
    const task = t.collect();
    await vi.waitFor(() => {
      expect(t.serve).toHaveBeenCalled();
    });
    t.abort.abort();
    pending.resolve(writerJson(writerReviewed()));
    await expect(task).rejects.toThrow();
    expect(t.locks.claims).toEqual([]);
    expect(localStorage.getItem(storageKey)).toBe(t.raw);
  });
});

describe("#214 项目页面的过期备份检查", () => {
  it.each(["正常", "服务暂不可用", "禁止本机读取", "离开"] as const)(
    "%s 不阻断进入或把失败当成已清理",
    async (mode) => {
      const t = await fixture();
      const response = delayedRead<Response>();
      if (mode === "服务暂不可用") t.serve.mockImplementationOnce(() => writerFailure("internal_error", 503));
      if (mode === "禁止本机读取")
        vi.spyOn(Storage.prototype, "key").mockImplementation(() => {
          throw new DOMException("禁止访问", "SecurityError");
        });
      if (mode === "离开") t.serve.mockImplementationOnce(() => response.promise);
      const view = render(createElement(ProjectBackups, { projectId: PROJECT }));
      if (mode === "离开") {
        await waitFor(() => {
          expect(t.serve).toHaveBeenCalledOnce();
        });
        view.unmount();
        await act(async () => {
          response.resolve(writerJson(writerReviewed()));
          await response.promise;
        });
        expect(t.locks.claims).toEqual([]);
      } else if (mode === "正常") {
        await waitFor(() => {
          expect(savedLocal()?.backup).toBeNull();
        });
        expect(savedLocal()?.working?.content).toBe(keep);
        expect(screen.queryByRole("status")).toBeNull();
        return;
      } else expect(await screen.findByRole("status")).toHaveTextContent("无法核实的副本已保留");
      expect(localStorage.getItem(storageKey)).toBe(t.raw);
      expect(t.locks.held.size).toBe(0);
    }
  );
});
