/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：启动和提交后扫描已保存的委托，串行处理唤醒、分页与停机。
 */

import type { WritingJob } from "../repositories/writing-attempts.ts";

export type WritingScan = (cursor: string | null, limit: number) => Promise<readonly WritingJob[]>;
export interface WritingCoordinator {
  start(): void;
  wake(): void;
  close(): Promise<void>;
}
interface Options {
  scan: WritingScan;
  execute: (job: WritingJob, signal: AbortSignal) => Promise<void>;
  onError: (operation: "scan" | "execute", taskId?: string) => void;
}

const PAGE = 20;
export function createWritingCoordinator(deps: Options): WritingCoordinator {
  const shutdown = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  let running: Promise<void> | undefined;
  let requested = false;
  const open = () => !shutdown.signal.aborted;
  async function sweep() {
    let cursor: string | null = null;
    do {
      const rows = await deps.scan(cursor, PAGE);
      for (const job of rows) {
        if (!open()) return;
        try {
          await deps.execute(job, shutdown.signal);
        } catch {
          deps.onError("execute", job.writerTaskId);
        }
      }
      cursor = rows.length === PAGE ? (rows.at(-1)?.writerTaskId ?? null) : null;
    } while (cursor && open());
  }
  function wake() {
    if (!open() || !timer) return;
    if (running) {
      requested = true;
      return;
    }
    requested = false;
    running = sweep()
      .catch(() => {
        deps.onError("scan");
      })
      .finally(() => {
        running = undefined;
        if (requested) wake();
      });
  }
  return {
    start() {
      if (!open() || timer) return;
      timer = setInterval(wake, 30000);
      timer.unref();
      wake();
    },
    wake,
    async close() {
      if (timer) clearInterval(timer);
      shutdown.abort();
      await running;
    }
  };
}
