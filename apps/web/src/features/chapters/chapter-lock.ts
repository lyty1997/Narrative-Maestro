/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：按登录账号和章节申请、借用、归还真实 Web Lock，拒绝过期持有权。
 */

import { AuthMeResponseSchema, UuidSchema, type AuthMeResponse } from "@narrative-maestro/shared";
import type { ChapterRoute } from "./use-chapter-detail.ts";
import type { AcquireChapterWrite, ChapterWriteLease } from "./write-access.ts";

export interface ChapterPartition extends ChapterRoute {
  readonly tenantId: string;
  readonly userId: string;
  readonly authEpoch: string;
}

function canonical(value: string): string {
  return UuidSchema.parse(value).toLowerCase();
}

/** 只从已确认的 auth/me 及其登录代次取身份，不解析 Cookie 或 URL 中的账号。 */
export function chapterPartition(
  session: AuthMeResponse,
  epoch: string,
  route: ChapterRoute
): ChapterPartition {
  const { tenant, user } = AuthMeResponseSchema.parse(session);
  return Object.freeze({
    tenantId: canonical(tenant.id),
    userId: canonical(user.id),
    projectId: canonical(route.projectId),
    chapterId: canonical(route.chapterId),
    authEpoch: canonical(epoch)
  });
}

export type ProjectPartition = Pick<ChapterPartition, "tenantId" | "userId" | "projectId">;

export function projectPartitionKey(scope: ProjectPartition): string {
  return [scope.tenantId, scope.userId, scope.projectId].map(canonical).join(":");
}

export function chapterPartitionKey(scope: ChapterPartition): string {
  return projectPartitionKey(scope) + ":" + canonical(scope.chapterId);
}

export class ChapterLockUnavailableError extends Error {
  override readonly name = "ChapterLockUnavailableError";
  constructor() {
    super("浏览器无法取得本章独占编辑权，当前仅可阅读。");
  }
}

export type RequestChapterLock = (name: string, run: (granted: boolean) => Promise<void>) => Promise<void>;

export const requestBrowserChapterLock: RequestChapterLock = (name, run) => {
  if (typeof navigator === "undefined" || !("locks" in navigator)) throw new ChapterLockUnavailableError();
  // ifAvailable 不能与 signal 一起传给 request。递交时再检查申请者是否已经离页。
  return navigator.locks.request(name, { mode: "exclusive", ifAvailable: true }, (lock) =>
    run(lock !== null && lock.mode === "exclusive" && lock.name === name)
  );
};

export class ChapterLock {
  readonly scope: ChapterPartition;
  readonly name: string;
  #held: ChapterWriteLease | undefined;
  #borrowed: ChapterWriteLease | undefined;
  #period: symbol | undefined;

  /** 用于区分同一页面重新接手前后的读取，不能用作写入资格。 */
  get period(): symbol | undefined {
    return this.#period;
  }

  constructor(
    scope: ChapterPartition,
    private readonly authorised: () => boolean,
    private readonly request: RequestChapterLock = requestBrowserChapterLock
  ) {
    this.scope = Object.freeze({
      tenantId: canonical(scope.tenantId),
      userId: canonical(scope.userId),
      projectId: canonical(scope.projectId),
      chapterId: canonical(scope.chapterId),
      authEpoch: canonical(scope.authEpoch)
    });
    this.name = "nm:chapter-write:" + chapterPartitionKey(scope);
  }

  canRead(): boolean {
    try {
      return this.authorised();
    } catch {
      return false;
    }
  }

  owns(lease: ChapterWriteLease): boolean {
    // 主锁的 abort 监听器会同步执行，借用资格须与主锁同时失效。
    return (
      !!this.#held &&
      !this.#held.signal.aborted &&
      (lease === this.#held || lease === this.#borrowed) &&
      !lease.signal.aborted &&
      this.canRead()
    );
  }

  /** 退出时认证代次可能已经失效。只识别仍未归还的原始编辑锁，不承认借用者或同名对象。 */
  holdsEditor(lease: ChapterWriteLease): boolean {
    return this.#held === lease && !lease.signal.aborted;
  }

  readonly acquire: AcquireChapterWrite = (signal) =>
    new Promise((resolve, reject) => {
      if (signal.aborted || !this.canRead() || this.#held) {
        resolve(null);
        return;
      }
      let issued: ChapterWriteLease | undefined;
      const cancel = (): void => {
        resolve(null);
      };
      const detach = (): void => {
        signal.removeEventListener("abort", cancel);
      };
      signal.addEventListener("abort", cancel, { once: true });
      const failed = (): void => {
        detach();
        issued?.release();
        reject(new ChapterLockUnavailableError());
      };
      try {
        void this.request(this.name, (granted) => {
          detach();
          if (!granted || signal.aborted || !this.canRead() || this.#held) {
            resolve(null);
            return Promise.resolve();
          }
          // 回调的 Promise 才代表底层持有期，交付给页面的 Promise 必须在此期间先完成。
          return new Promise<void>((finish) => {
            issued = this.#issue(() => {
              this.#period = undefined;
              this.#held = undefined;
              this.#borrowed?.release();
              finish();
            });
            this.#held = issued;
            this.#period = Symbol();
            resolve(issued);
          });
        }).then(() => {
          detach();
          issued?.release();
          if (!issued) resolve(null);
        }, failed);
      } catch {
        failed();
      }
    });

  /** 只有明确给出本页编辑锁才能借用，不嵌套申请，也不把其它命令默认为当前编辑者。 */
  borrow(editor: ChapterWriteLease): ChapterWriteLease | null {
    if (!this.holdsEditor(editor) || !this.canRead() || this.#borrowed) return null;
    this.#borrowed = this.#issue(() => {
      this.#borrowed = undefined;
    });
    return this.#borrowed;
  }

  #issue(release: () => void): ChapterWriteLease {
    const owner = new AbortController();
    const lease: ChapterWriteLease = Object.freeze({
      projectId: this.scope.projectId,
      chapterId: this.scope.chapterId,
      signal: owner.signal,
      isCurrent: () => this.owns(lease),
      release: () => {
        if (owner.signal.aborted) return;
        owner.abort();
        release();
      }
    });
    return lease;
  }
}
