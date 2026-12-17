/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：仅在隔离 CLI 与无模型手写联验中阻断模型计划与派发，核对 API 派生进程权限，并在退出时独立报告计数。
 */

import { subscribe } from "node:diagnostics_channel";
import { writeSync } from "node:fs";
import { DeepSeekProvider, LlmGateway, MockLlmProvider } from "@narrative-maestro/llm";

export function auditExternalCliRun(): void {
  if (
    !process.connected ||
    !process.execArgv.includes("--permission") ||
    process.permission.has("child") ||
    process.permission.has("worker") ||
    process.env["DEEPSEEK_API_KEY"] !== undefined ||
    process.env["OPENAI_API_KEY"] !== undefined
  )
    throw new Error("隔离联验必须关闭子进程和模型密钥");
  let calls = 0;
  let launches = 0;
  function denied(): never {
    calls++;
    throw new Error("本次联验不允许模型计划或调用");
  }
  // 仅替换这个受管测试进程的调用边界。即使上层把异常转换成业务响应也会在退出时判退。
  for (const [target, methods] of [
    [LlmGateway.prototype, ["planCall", "callStream"]],
    [MockLlmProvider.prototype, ["call", "callStream"]],
    [DeepSeekProvider.prototype, ["call", "callStream"]]
  ] as const) {
    for (const method of methods) {
      if (typeof Object.getOwnPropertyDescriptor(target, method)?.value !== "function")
        throw new Error("待核查的模型入口已变化");
      Object.defineProperty(target, method, { value: denied, writable: false, configurable: false });
    }
  }
  subscribe("child_process", () => {
    launches++;
  });
  // 独立的管道只传计数，不能拿普通日志或启动时的零值替代整个运行期的终值。
  writeSync(4, "ready\n");
  process.once("exit", () => {
    writeSync(4, "model=" + String(calls) + " child=" + String(launches) + "\n");
    if (calls || launches) process.exitCode = 1;
  });
}
