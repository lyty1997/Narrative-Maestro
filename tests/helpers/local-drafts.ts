/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：为章节锁、本地草稿和恢复测试提供共享账号分区与可控存储故障。
 */

import { type AuthMeResponse } from "@narrative-maestro/shared";
import {
  ChapterLock,
  chapterPartition,
  type ChapterPartition,
  type RequestChapterLock
} from "../../apps/web/src/features/chapters/chapter-lock.ts";
import type { ChapterWriteLease } from "../../apps/web/src/features/chapters/write-access.ts";
import type {
  LocalCopies,
  LocalDraftRecord,
  LocalInput
} from "../../apps/web/src/features/editor/draft-record.ts";
import { LocalDraftStore, type LocalRead } from "../../apps/web/src/features/editor/local-drafts.ts";
import { CHAPTER, PROJECT, TASK, OTHER, RULE, SHA, EVENT } from "./writer-fixture.ts";

export const userSession: AuthMeResponse = {
  user: { id: TASK, name: null, email: "author@example.invalid", image: null, timezone: "Asia/Shanghai" },
  tenant: { id: OTHER, name: "测试空间", role: "owner", plan: "free" },
  features: { graph_builder: false, stylist: false, import_analysis: false }
};
export const partition = chapterPartition(userSession, RULE, { projectId: PROJECT, chapterId: CHAPTER });
export const input: LocalInput = {
  draft_session_id: EVENT,
  content: "一\r\n\n二 🙂\n",
  chapter_revision: 7,
  base_git_ref: SHA,
  draft_revision: 4
};
export const syncBasis = { chapter_revision: 7, base_git_ref: SHA, draft_revision: 5 };
export const publishedBasis = { chapter_revision: 8, base_git_ref: "b".repeat(40), draft_revision: 6 };

export function copies(read: LocalRead): LocalCopies {
  if (read.kind !== "ready") throw new Error("预期能读取当前账号的副本");
  return read;
}

export async function take(lock: ChapterLock): Promise<ChapterWriteLease> {
  const lease = await lock.acquire(new AbortController().signal);
  if (!lease) throw new Error("预期可取得本章锁");
  return lease;
}

export class LocalEnvironment {
  readonly raw = new Map<string, string>();
  readonly held = new Set<string>();
  readonly reads: string[] = [];
  readonly writes: string[] = [];
  time = 1_800_000_000_000;
  fault: "get" | "set" | "delete" | "quota" | "security" | "serialize" | "truncate" | undefined;

  readonly request: RequestChapterLock = async (name, run) => {
    if (this.held.has(name)) return run(false);
    this.held.add(name);
    try {
      await run(true);
    } finally {
      this.held.delete(name);
    }
  };

  store(
    overrides: Partial<ChapterPartition> = {},
    canRead: () => boolean = () => true,
    request: RequestChapterLock = this.request
  ): LocalDraftStore {
    return new LocalDraftStore(new ChapterLock({ ...partition, ...overrides }, canRead, request), {
      storage: () => {
        if (this.fault === "security") throw new DOMException("拒绝访问", "SecurityError");
        return this;
      },
      now: () => this.time,
      stringify: (record: LocalDraftRecord) => {
        if (this.fault === "serialize") throw new TypeError("序列化失败");
        if (this.fault === "truncate") return "{}";
        return JSON.stringify(record);
      }
    });
  }

  getItem(key: string): string | null {
    this.reads.push(key);
    if (this.fault === "get") throw new Error("读取失败");
    return this.raw.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    if (this.fault === "set") throw new Error("写入失败");
    if (this.fault === "quota") throw new DOMException("空间不足", "QuotaExceededError");
    this.writes.push(key);
    this.raw.set(key, value);
  }
  removeItem(key: string): void {
    if (this.fault === "delete") throw new Error("删除失败");
    this.writes.push(key);
    this.raw.delete(key);
  }
}
