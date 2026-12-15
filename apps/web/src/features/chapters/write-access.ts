/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：界定同章写入者向短期命令提供的借用资格与归还边界。
 */

import { waitForOperation } from "../../api/operation-utils.ts";
import type { ChapterRoute } from "./use-chapter-detail.ts";

/** 由页面向命令提供一次持有权。编辑器已持锁时只归还借用，不能释放整个编辑期的锁。 */
export interface ChapterWriteLease extends ChapterRoute {
  readonly signal: AbortSignal;
  isCurrent(): boolean;
  release(): void;
}

export type AcquireChapterWrite = (signal: AbortSignal) => Promise<ChapterWriteLease | null>;

export function holdsChapter(lease: ChapterWriteLease, route: ChapterRoute): boolean {
  return (
    !lease.signal.aborted &&
    lease.projectId === route.projectId &&
    lease.chapterId === route.chapterId &&
    lease.isCurrent()
  );
}

/** 浏览器的 ifAvailable 不能附加 signal。等待者被取消时，必须归还迟到的锁。 */
export async function waitForChapterWrite(
  acquire: AcquireChapterWrite,
  signal: AbortSignal
): Promise<ChapterWriteLease | null> {
  signal.throwIfAborted();
  const pending = acquire(signal);
  try {
    return await waitForOperation(pending, signal);
  } catch (error) {
    void pending.then(
      (late) => {
        late?.release();
      },
      () => undefined
    );
    throw error;
  }
}
