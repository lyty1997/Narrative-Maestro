/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：分别约束本地备份的最迟尝试、输入静默和连续编辑的最长同步间隔。
 */

import { operationTimeRemaining } from "../../api/operation-utils.ts";

const IDLE = 5_000;
const LIMIT = 60_000;

function timer(ms: number, callback: () => void) {
  const remaining = operationTimeRemaining(ms);
  const handle = setTimeout(callback, ms);
  return { handle, remaining };
}

export class DraftSchedule {
  #local: ReturnType<typeof timer> | undefined;
  #idle: ReturnType<typeof timer> | undefined;
  #limit: ReturnType<typeof timer> | undefined;

  constructor(
    private readonly backup: () => void,
    private readonly save: (reason: "idle" | "limit") => void
  ) {}

  changed(): void {
    // 输入只推迟静默保存。持续输入不能推迟首笔备份与整批同步的截止时间。
    clearTimeout(this.#idle?.handle);
    this.#arm(IDLE, IDLE, LIMIT);
  }

  #arm(idle: number, local: number | undefined, limit: number): void {
    // 同时到期先走保存，保存本身先备份并清除其它定时器。
    this.#idle = timer(idle, () => {
      this.save("idle");
    });
    if (local !== undefined)
      this.#local ??= timer(local, () => {
        this.#local = undefined;
        this.backup();
      });
    this.#limit ??= timer(limit, () => {
      this.save("limit");
    });
  }

  pause(): () => void {
    const idle = this.#idle?.remaining(),
      local = this.#local?.remaining(),
      limit = this.#limit?.remaining();
    this.clear();
    // 取消不算新输入。不能让反复打开确认窗口拖延原来的截止时间或给恢复稿新建定时器。
    return () => {
      if (idle !== undefined && limit !== undefined) this.#arm(idle, local, limit);
    };
  }

  clear(): void {
    clearTimeout(this.#local?.handle);
    clearTimeout(this.#idle?.handle);
    clearTimeout(this.#limit?.handle);
    this.#local = this.#idle = this.#limit = undefined;
  }
}
