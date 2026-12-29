/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：只在开发控制端将写作机的脱敏失败映射到本轮阶段。
 */

// 证书交付后，控制端在等待写作机的最终结果。只传递格式受限的阶段和错误码，
// 不能回显进程输出，也不能把交付之后的失败归给上一个控制步骤。
export function originFailure(output: string, delivered: boolean, previous: string) {
  const failure = /^\{"scope":"e03","failed":"([a-z0-9-]{1,48})"(?:,"reason":"([A-Z0-9_]{3,24})")?\}$/mu.exec(
    output
  );
  const phase = failure?.[1];
  const step = delivered ? "164-" + (phase ?? "result") : previous;
  return { step, phase, reason: failure?.[2] };
}

// 控制端只能在尚未尝试交付服务端证书时取消安装。SSH 回执丢失时，
// 桌面可能已经收到证书，必须保留现场，按设备禁用记录走正常回收。
type Desktop = (op: string, extra?: Record<string, unknown>) => string[];
export function watchInstallation() {
  let pending: Desktop | undefined;
  return {
    bind:
      (send: Desktop): Desktop =>
      (op, extra) => {
        if (op === "start") pending = send;
        if (op === "deliver" || op === "collect") pending = undefined;
        return send(op, extra);
      },
    cancel() {
      const send = pending;
      pending = undefined;
      if (!send) return;
      try {
        if (send("cancel-install").at(-1) === "UNPAIRED CLEAN") return "UNPAIRED CLEAN";
      } catch {
        // 无回执或桌面核身失败都不能确认清理。不重试、不回显远端输出。
      }
      return "UNPAIRED HOLD";
    }
  };
}
