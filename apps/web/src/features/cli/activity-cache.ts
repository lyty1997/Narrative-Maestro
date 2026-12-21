/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：用同一 IndexedDB 读写事务核对并登记发送窗口，事务完成前不通知服务端。
 */

import type { ActivityDecision } from "./activity-timer.ts";

// 单独的 localStorage 读写即使放在 Web Lock 内，不同浏览器进程也可能读到旧快照。
// 只用一个记录保存短期限频标记。输入、排队任务和请求身份都留在页面内存。
export function updateStamps(
  signal: AbortSignal,
  decide: (saved: unknown, put: (value: unknown) => void) => ActivityDecision
): Promise<ActivityDecision> {
  signal.throwIfAborted();
  const cancel = new AbortController();
  return new Promise<ActivityDecision>((resolve, reject) => {
    const open = indexedDB.open("nm.cli.activity.v1", 1);
    signal.addEventListener(
      "abort",
      () => {
        reject(new Error("活动登记已取消"));
      },
      { once: true, signal: cancel.signal }
    );
    open.onupgradeneeded = () => {
      open.result.createObjectStore("timing");
    };
    open.onerror = () => {
      reject(open.error ?? new Error("无法打开活动时间记录"));
    };
    open.onsuccess = () => {
      const db = open.result;
      try {
        signal.throwIfAborted();
        const tx = db.transaction("timing", "readwrite");
        let decision: ActivityDecision | undefined;
        tx.onabort = () => {
          reject(tx.error ?? new Error("活动时间未登记"));
        };
        tx.oncomplete = () => {
          if (decision) resolve(decision);
          else reject(new Error("缺少活动登记结果"));
        };
        const store = tx.objectStore("timing");
        const prior = store.get("recent");
        prior.onsuccess = () => {
          try {
            signal.throwIfAborted();
            decision = decide(prior.result, (value) => {
              store.put(value, "recent");
            });
          } catch (cause) {
            tx.abort();
            reject(new Error("无法核对活动时间", { cause }));
          }
        };
      } catch (cause) {
        reject(new Error("无法登记活动时间", { cause }));
      } finally {
        // close 阻止创建新事务，当前事务完成或回滚后浏览器会实际释放连接。
        db.close();
      }
    };
  }).finally(() => {
    cancel.abort();
  });
}
