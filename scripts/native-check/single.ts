/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：逐次启动登记的原生进程，限定输入输出和退出码，不在断言中展开授权或正文。
 */

import assert from "node:assert/strict";
import { z } from "zod";
import { CliPairPendingSchema, createUuidV7 } from "@narrative-maestro/shared";
import { runChild } from "./process.ts";
import { privateVault } from "./keyring.ts";

export async function independentClient(exe: string, cwd: string) {
  const keyring = privateVault(cwd);
  const processes = new Set<number>();
  let env: NodeJS.ProcessEnv;
  const restart = async () => {
    env = await keyring.start();
  };
  try {
    await restart();
  } catch (e) {
    await keyring.close();
    throw e;
  }
  async function run(
    command: string,
    frame: unknown,
    status = 0,
    check?: (diagnostic: Buffer) => void,
    at = cwd
  ): Promise<unknown> {
    const value = await runChild({
      exe,
      cwd: at,
      args: [...command.split(" "), "--jsonl"],
      status,
      env,
      input: typeof frame === "string" ? frame : JSON.stringify(frame) + "\n",
      onExited: (pid, errors) => {
        processes.add(pid);
        check?.(errors);
      }
    });
    if (!/^[^\r\n]+\r?\n$/u.test(value) || value.includes('"proof"')) throw new Error("原生单次输出异常");
    return JSON.parse(value) as unknown;
  }
  async function error(
    cmd: string,
    frame: unknown,
    code: string,
    status = 1,
    check?: (diagnostic: Buffer) => void
  ) {
    const result = await run(cmd, frame, status, check);
    assert.ok(z.strictObject({ error_code: z.literal(code) }).safeParse(result).success);
  }
  return {
    run,
    error,
    restart,
    env: () => env,
    count: () => processes.size,
    close: keyring.close,
    login: async () => CliPairPendingSchema.parse(await run("auth login", { op: "pair.begin" })),
    status: (session_id: string) => run("auth status", { op: "status", session_id }),
    logout: (session_id: string) =>
      run("auth logout", { op: "auth.logout", session_id, operation_id: createUuidV7() })
  };
}
