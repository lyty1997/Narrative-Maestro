/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在会话范围内把离开请求交还当前页面，并保留不包含身份和正文的备份失败提示。
 */

"use client";
import * as React from "react";
import { guardHistory } from "./history-guard.ts";
import styles from "./leave-guard.module.css";

export type LeaveRequest = (reason: "route" | "logout", proceed: () => void) => void;

const key = "nm:backup_warning";
export class LeaveGuard {
  #active: LeaveRequest | undefined;
  #warning = false;
  readonly #listeners = new Set<() => void>();

  bind(request: LeaveRequest): () => void {
    if (this.#active) throw new Error("同一页面只能有一个离开守卫。");
    this.#active = request;
    const stop = guardHistory(window, (go) => {
      request("route", go);
    });
    return () => {
      stop();
      if (this.#active === request) this.#active = undefined;
    };
  }

  intercept(reason: "route" | "logout", proceed: () => void): boolean {
    if (!this.#active) return false;
    this.#active(reason, proceed);
    return true;
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  };
  readonly warning = (): boolean => this.#warning;
  restore(): void {
    try {
      if (window.sessionStorage.getItem(key) === "1") this.report(true);
    } catch {
      // 会话存储不可用时仍在本页报告，不能让通知失败阻塞身份隔离。
    }
  }
  report(value = true): void {
    this.#warning = value;
    try {
      if (value) window.sessionStorage.setItem(key, "1");
      else window.sessionStorage.removeItem(key);
    } catch {
      // 外部切换可能触发整页重载。仅尽力留下一位提示，不在存储内保留账号、章节或失败详情。
    }
    for (const listener of this.#listeners) listener();
  }
}

export const LeaveContext = React.createContext<LeaveGuard | null>(null);
export function BackupWarning({ guard }: Readonly<{ guard: LeaveGuard }>): React.ReactNode {
  const show = React.useSyncExternalStore(guard.subscribe, guard.warning, () => false);
  React.useEffect(() => {
    guard.restore();
  }, [guard]);
  return show ? (
    <div className={styles["warning"]} role="alert">
      <span>最后一次本地备份失败，最新修改可能未保存。请用原账号核对工作稿。</span>
      <button
        type="button"
        onClick={() => {
          guard.report(false);
        }}
      >
        知道了
      </button>
    </div>
  ) : null;
}
