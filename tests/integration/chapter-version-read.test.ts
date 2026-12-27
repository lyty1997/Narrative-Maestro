/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证章节版本消息补查的 HTTP 结果、失败收敛与并发边界。
 */

import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";

import type {
  ChapterVersionRecord,
  ChapterVersionRepository,
  GitCommitMeta,
  GitCommitQuery,
  GitContentStore,
  GitHistoryReader,
  TenantDb,
  WithTenantTransaction
} from "@narrative-maestro/core";

import { rootLogger } from "../../apps/api/src/lib/logger.ts";
import { onError } from "../../apps/api/src/middleware/error-handler.ts";
import { createChapterRoutes } from "../../apps/api/src/routes/chapters.ts";
import type { AppEnv } from "../../apps/api/src/types.ts";
import { createChapterVersionReadMethods } from "../../packages/core/src/services/chapter-version-read.ts";

const PROJECT = "00000000-0000-7000-8000-000000000100";
const CHAPTER = "00000000-0000-7000-8000-000000000200";
const USER = "00000000-0000-7000-8000-000000000001";
const CTX = { tenantId: USER, userId: USER };
const TIME = new Date("2026-01-01T00:00:00.000Z");

function version(gitRef: string): ChapterVersionRecord {
  return {
    id: USER,
    tenantId: USER,
    projectId: PROJECT,
    chapterId: CHAPTER,
    gitRef,
    source: "author",
    note: null,
    createdByUserId: USER,
    createdAt: TIME
  };
}

function harness(
  rows: readonly ChapterVersionRecord[],
  read: (query: Readonly<GitCommitQuery>) => Promise<readonly GitCommitMeta[]>,
  nextCursor: string | null = null
) {
  let transactionActive = false;
  const listVersions = vi.fn<ChapterVersionRepository["listVersions"]>(() =>
    Promise.resolve({ items: [...rows], nextCursor })
  );
  const db = {
    chapters: {
      findChapterById: () => Promise.resolve({ projectId: PROJECT, chapterNumber: 1, deletedAt: null })
    },
    projects: { findProjectById: () => Promise.resolve({ gitRepoPath: "repos/project", deletedAt: null }) },
    chapterVersions: { listVersions, findByGitRef: () => Promise.resolve(rows[0] ?? null) }
  } as unknown as TenantDb;
  const withTenantTransaction: WithTenantTransaction = async (_ctx, fn) => {
    transactionActive = true;
    try {
      return await fn(db);
    } finally {
      transactionActive = false;
    }
  };
  const listCommits = vi.fn<GitHistoryReader["listCommits"]>((_repo, _path, query) => {
    expect(transactionActive).toBe(false);
    return read(query);
  });
  const getFile = vi.fn<GitContentStore["getFile"]>();
  const service = createChapterVersionReadMethods({
    withTenantTransaction,
    gitContentStore: { getFile, commitFile: vi.fn() },
    gitHistoryReader: { listCommits }
  });
  const app = new Hono<AppEnv>();
  app.use("*", async (c, next) => {
    c.set("tenantContext", CTX);
    c.set("requestContext", { requestId: USER, traceId: USER, startedAt: TIME });
    c.set("logger", rootLogger);
    await next();
  });
  // 本组只调用版本列表路由；其余 service 不参与这条请求。
  app.route(
    "/api/v1/chapters",
    createChapterRoutes({ chapterService: service } as unknown as Parameters<typeof createChapterRoutes>[0])
  );
  app.onError(onError);
  return { app, service, getFile, listCommits, listVersions };
}

it("执行取消传至版本正文和提交历史，两路退出后才返回取消原因", async () => {
  const sha = "a".repeat(40);
  const controller = new AbortController();
  const reason = new Error("执行已停止");
  let fileSettled = false;
  const { service, getFile, listCommits } = harness([version(sha)], () => {
    controller.abort(reason);
    return Promise.resolve([]);
  });
  getFile.mockImplementation(async () => {
    await new Promise<void>((resolve) => setImmediate(resolve));
    fileSettled = true;
    return null;
  });
  const read = service.getVersion(CTX, CHAPTER, sha, { executionSignal: controller.signal });
  await expect(read).rejects.toBe(reason);
  expect(fileSettled).toBe(true);
  expect(getFile.mock.calls[0]?.[3]?.executionSignal).toBe(controller.signal);
  expect(listCommits.mock.calls[0]?.[3]?.executionSignal).toBe(controller.signal);
});

describe("章节版本列表 message 补查", () => {
  it("同毫秒 SHA 逆序时，真实 HTTP 路由保留 PG 顺序并补全较新 commit 的 message", async () => {
    const older = "f".repeat(64);
    const newer = "0".repeat(64);
    const history = [
      { sha: newer, message: "新版本" },
      { sha: older, message: "旧版本" }
    ];
    const { app, listCommits } = harness([version(older), version(newer)], (query) => {
      const start = history.findIndex((entry) => entry.sha === query.ref);
      return Promise.resolve(start < 0 ? [] : history.slice(start, start + query.limit));
    });

    const response = await app.request(`/api/v1/chapters/${CHAPTER}/versions?limit=50`);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      data: [
        { sha: older, message: "旧版本" },
        { sha: newer, message: "新版本" }
      ],
      page: { has_more: false, next_cursor: null }
    });
    expect(listCommits.mock.calls.map((call) => call[2])).toEqual([
      { ref: older, limit: 12 },
      { ref: newer, limit: 1 }
    ]);
  });

  it("完整命中时只读取一次；空页不访问 Gitea，包括真实空 message", async () => {
    const first = "a".repeat(64);
    const second = "b".repeat(64);
    const full = harness([version(first), version(second)], () =>
      Promise.resolve([
        { sha: first, message: "" },
        { sha: second, message: "已有" }
      ])
    );
    const page = await full.service.listVersions(CTX, CHAPTER, { limit: 50 });
    expect(page.items.map((item) => item.commitMessage)).toEqual(["", "已有"]);
    expect(full.listCommits).toHaveBeenCalledTimes(1);

    const empty = harness([], () => Promise.reject(new Error("空页不应调用")));
    await expect(empty.service.listVersions(CTX, CHAPTER, { limit: 50 })).resolves.toEqual({
      items: [],
      nextCursor: null
    });
    expect(empty.listCommits).not.toHaveBeenCalled();
  });

  it("深页补查窗口外 SHA；不存在或返回其他 SHA 时不误填，并保留 cursor", async () => {
    const [anchor, outside, missing, mismatch] = ["a", "b", "c", "d"].map((char) => char.repeat(64));
    if (anchor === undefined || outside === undefined || missing === undefined || mismatch === undefined) {
      throw new Error("测试数据缺失");
    }
    const { service, listCommits, listVersions } = harness(
      [version(anchor), version(outside), version(missing), version(mismatch)],
      (query) => {
        if (query.ref === anchor) return Promise.resolve([{ sha: anchor, message: "锚点" }]);
        if (query.ref === outside) return Promise.resolve([{ sha: outside, message: "窗口外" }]);
        if (query.ref === mismatch) return Promise.resolve([{ sha: anchor, message: "错误的祖先" }]);
        return Promise.resolve([]);
      },
      "bmV4dA"
    );
    const page = await service.listVersions(CTX, CHAPTER, { limit: 4, cursor: "ZGVlcA" });
    expect(page.items.map((item) => item.commitMessage)).toEqual(["锚点", "窗口外", "", ""]);
    expect(page.nextCursor).toBe("bmV4dA");
    expect(listVersions).toHaveBeenCalledWith(CHAPTER, { limit: 4, cursor: "ZGVlcA" });
    expect(listCommits.mock.calls.map((call) => call[2])).toEqual([
      { ref: anchor, limit: 14 },
      { ref: outside, limit: 1 },
      { ref: missing, limit: 1 },
      { ref: mismatch, limit: 1 }
    ]);
  });

  it("多批补查最多并发 4 个，并在完成后返回全部消息", async () => {
    const refs = Array.from({ length: 50 }, (_, index) => index.toString(16).padStart(2, "0").repeat(32));
    const anchor = refs[0];
    if (anchor === undefined) throw new Error("测试锚点缺失");
    let active = 0;
    let peak = 0;
    const { service, listCommits } = harness(refs.map(version), async (query) => {
      if (query.ref === anchor) return [{ sha: anchor, message: "锚点" }];
      active += 1;
      peak = Math.max(peak, active);
      await new Promise<void>((resolve) => setImmediate(resolve));
      active -= 1;
      return [{ sha: query.ref, message: `消息-${query.ref.slice(0, 2)}` }];
    });
    const page = await service.listVersions(CTX, CHAPTER, { limit: 50 });
    expect(page.items.map((item) => item.commitMessage)).toEqual([
      "锚点",
      ...refs.slice(1).map((ref) => `消息-${ref.slice(0, 2)}`)
    ]);
    expect(listCommits).toHaveBeenCalledTimes(50);
    expect(peak).toBe(4);
    expect(active).toBe(0);
  });

  it("补查失败等待同批请求全部结算，返回 gitea.unavailable 且不启动下一批", async () => {
    const refs = Array.from({ length: 7 }, (_, index) => index.toString(16).repeat(64));
    const anchor = refs[0];
    if (anchor === undefined) throw new Error("测试锚点缺失");
    const pending: { resolve: () => void; reject: (error: Error) => void }[] = [];
    let active = 0;
    let settled = false;
    const { app, listCommits } = harness(refs.map(version), (query) => {
      if (query.ref === anchor) return Promise.resolve([{ sha: anchor, message: "锚点" }]);
      active += 1;
      return new Promise<readonly GitCommitMeta[]>((resolve, reject) => {
        pending.push({
          resolve: () => {
            resolve([{ sha: query.ref, message: "完成" }]);
          },
          reject
        });
      }).finally(() => {
        active -= 1;
      });
    });
    const outcome = Promise.resolve(app.request(`/api/v1/chapters/${CHAPTER}/versions?limit=50`)).then(
      (response) => {
        settled = true;
        return response;
      }
    );
    try {
      await vi.waitFor(() => {
        expect(pending).toHaveLength(4);
      });
      pending[0]?.reject(new Error("测试故障"));
      await vi.waitFor(() => {
        expect(active).toBe(3);
      });
      expect(settled).toBe(false);
      for (const call of pending.slice(1)) call.resolve();
      const response = await outcome;
      expect(response.status).toBe(503);
      expect(await response.json()).toMatchObject({ error_code: "gitea.unavailable" });
      expect(active).toBe(0);
      expect(listCommits).toHaveBeenCalledTimes(5);
    } finally {
      for (const call of pending) call.resolve();
      await outcome;
    }
  });
});
