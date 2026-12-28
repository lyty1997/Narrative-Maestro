/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：用独立测试进程证明 CLI 联验能发现被业务代码捕获的模型调用及派生进程尝试。
 */

import { spawn } from "node:child_process";
import { expect, it } from "vitest";

async function probe(action: string, secret = false) {
  const child = spawn(
    process.execPath,
    [
      "--permission",
      "--allow-fs-read=" + process.cwd(),
      "--experimental-transform-types",
      "--input-type=module",
      "-e",
      `
      import { auditExternalCliRun } from "./scripts/lib/cli-api-audit.ts";
      import { LlmGateway, MockLlmProvider, DeepSeekProvider, LocalLlmProvider } from "@narrative-maestro/llm";
      import { spawn } from "node:child_process";
      auditExternalCliRun();
      ${action}
    `
    ],
    {
      shell: false,
      env: { NODE_ENV: "test", ...(secret ? { DEEPSEEK_API_KEY: "fake-for-isolation-test" } : {}) },
      stdio: ["ignore", "ignore", "ignore", "ipc", "pipe"]
    }
  );
  const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
    child.once("close", (code, signal) => {
      resolve({ code, signal });
    });
    child.once("error", reject);
  });
  const timer = setTimeout(() => {
    child.kill("SIGKILL");
  }, 10000);
  try {
    let report = "";
    child.stdio[4]?.on("data", (chunk: Buffer) => {
      report += chunk.toString();
    });
    const { code, signal } = await closed;
    expect(signal).toBeNull();
    return { code, report };
  } finally {
    clearTimeout(timer);
  }
}

it("#415 启动和退出均有完整的独立零计数，带模拟密钥的进程在就绪前停止", async () => {
  expect(await probe("")).toEqual({ code: 0, report: "ready\nmodel=0 child=0\n" });
  expect(await probe("", true)).toEqual({ code: 1, report: "" });
}, 24000);

it("#415 吞掉异常也不能把尝试调用或启动进程报成零", async () => {
  const result = await probe(`
    try { LlmGateway.prototype.planCall({}); } catch {}
    try { await MockLlmProvider.prototype.call({}); } catch {}
    try { await DeepSeekProvider.prototype.callStream({}); } catch {}
    try { await LocalLlmProvider.prototype.call({}); } catch {}
    try { await LocalLlmProvider.prototype.callStream({}); } catch {}
    try { spawn(process.execPath,["--version"]); } catch(error) {
      if(error.code!=="ERR_ACCESS_DENIED")throw error;
    }
  `);
  expect(result).toEqual({ code: 1, report: "ready\nmodel=5 child=1\n" });
}, 15000);
