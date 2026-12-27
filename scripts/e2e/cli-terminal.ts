/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：测试端通过独立前台进程配对和逐行发指令，环境不继承登录、数据库或模型配置。
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import {
  CliPairCodeSchema,
  CliContributionReceiptSchema,
  type CliContributionReceipt
} from "@narrative-maestro/shared";
import { z } from "zod";

export interface Terminal {
  readonly code: string;
  readonly send: (input: object) => Promise<unknown>;
}

// Windows 的 pnpm.cmd 需要命令解释器。直接使用同一 Node 入口，不把参数拼到 shell 字符串。
export const testCli =
  process.platform === "win32"
    ? {
        file: process.execPath,
        args: ["--disable-warning=ExperimentalWarning", "--experimental-strip-types", "scripts/maestro.ts"]
      }
    : { file: "pnpm", args: ["--silent", "maestro"] };

export async function withTerminal(
  origin: string,
  work: (terminal: Terminal) => Promise<void>,
  run: "pnpm" | "isolated" | "interrupt" = "pnpm"
): Promise<void> {
  assert.ok(/^http:\/\/127\.0\.0\.1:\d+$/u.test(origin));
  // 受管演练直接执行 maestro 的 Node 入口，避免中断包管理器后留下孤立的前台工具。
  const direct = run !== "pnpm";
  const args = direct
    ? [
        "--permission",
        ...["node_modules", "packages/shared", "scripts/maestro", "scripts/maestro.ts", "package.json"].map(
          (path) => "--allow-fs-read=" + resolve(path)
        ),
        "--disable-warning=ExperimentalWarning",
        "--experimental-strip-types",
        "scripts/maestro.ts"
      ]
    : testCli.args;
  const child = spawn(direct ? process.execPath : testCli.file, [...args, "--api", origin, "--jsonl"], {
    shell: false,
    env: direct
      ? { NODE_ENV: "test" }
      : { NODE_ENV: "test", PATH: process.env["PATH"], HOME: process.env["HOME"] },
    stdio: ["pipe", "pipe", "pipe"]
  });
  const closed = new Promise<number | null>((resolve) => {
    child.once("close", resolve);
    child.once("error", () => {
      resolve(null);
    });
  });
  let failed = false;
  child.stderr.on("data", (chunk: Buffer) => {
    if (chunk.length) failed = true;
  });
  child.stdin.on("error", () => {
    failed = true;
  });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const output = lines[Symbol.asyncIterator]();
  const read = async (): Promise<unknown> => {
    const timeout = setTimeout(() => {
      child.kill("SIGTERM");
      lines.close();
    }, 30000);
    try {
      const result = await output.next();
      if (result.done) throw new Error("助手进程未按时回答");
      try {
        return JSON.parse(result.value) as unknown;
      } catch {
        throw new Error("助手返回了不能识别的内容");
      }
    } finally {
      clearTimeout(timeout);
    }
  };
  const send = async (input: object): Promise<unknown> => {
    child.stdin.write(JSON.stringify(input) + "\n");
    return read();
  };
  let interrupted = false;
  try {
    const { pair_code: code } = z.strictObject({ pair_code: CliPairCodeSchema }).parse(await read());
    await work({ code, send });
    if (run === "interrupt") {
      assert.ok(child.kill("SIGKILL"));
      interrupted = true;
    } else z.strictObject({ ok: z.literal(true) }).parse(await send({ op: "exit" }));
  } finally {
    child.stdin.end();
    const timeout = setTimeout(() => {
      child.kill("SIGTERM");
    }, 5000);
    try {
      const status = await closed;
      assert.equal(status, interrupted ? null : 0);
      if (interrupted) assert.equal(child.signalCode, "SIGKILL");
      assert.equal(failed, false);
    } finally {
      clearTimeout(timeout);
      lines.close();
    }
  }
}

export async function confirm(t: Terminal, record: CliContributionReceipt) {
  const read = CliContributionReceiptSchema.parse(
    await t.send({ op: "receipt", operation_id: record.operation_id })
  );
  assert.deepEqual(read, record);
}
