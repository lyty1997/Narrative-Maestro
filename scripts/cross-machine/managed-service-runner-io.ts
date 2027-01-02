/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：只观察本机已核准的原站执行器。就绪仅触发真实登记核验，移除摘要、执行状态与正常退出分别核实。
 */

import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { z } from "zod";
import { completion, type Job } from "./batch-policy.ts";
import { parseLabRecord } from "./dedicated.ts";
import { guard } from "./lab.ts";
import { whileActive } from "./managed-service-pipe-io.ts";
import type { LocalCheck } from "./managed-service-registry.ts";
import type { Launch } from "./managed-service-pipe-records.ts";

function wakeup() {
  let signal: () => void = () => {
    throw Error("缺少进程通知");
  };
  const promise = new Promise<void>((resolve) => {
    signal = () => {
      resolve();
    };
  });
  return { promise, signal };
}

function check(fence: LocalCheck) {
  fence.signal.throwIfAborted();
  fence.check();
  fence.signal.throwIfAborted();
}

// 普通输入只在原准备程序和执行器之间交接。这里不接受路径、命令、凭据、外来进程号或任意待发送字节。
// 继续使用 --batch 的两条 stdout 记录和原确认顺序。stderr 只识别固定阶段，原样内容不出本机。
export function monitorBatch(
  child: ChildProcessWithoutNullStreams,
  input: Launch,
  prepared: Job,
  lifetime: AbortSignal,
  onFailure: () => void
) {
  const registrar = wakeup();
  const completed = wakeup();
  const returned = wakeup();
  const closed = wakeup();
  const halt = new AbortController();
  const signal = halt.signal;
  let expected: string | undefined;
  let proof: z.infer<typeof completion> | undefined;
  let ready = false;
  let enrolled = false;
  let answered = false;
  let verified = false;
  let closing = false;
  let exited = false;
  let cleanExit = false;
  let callbackFailed = false;
  let terminating = false;

  let pending = Buffer.alloc(0);
  let diag = "";
  let skip = false;
  const stages =
    input.scenario === "workbench"
      ? ["E03 PRODUCTION REVOKED", "E04 MOCK VERIFIED", "E03 BUSINESS OK", "DEVICES_CLEARED"]
      : ["E03 BUSINESS OK", "DEVICES_CLEARED"];
  let passed = 0;
  let businessFailed = false;

  function stop() {
    if (terminating) return;
    terminating = true;
    halt.abort();
    child.stdin.destroy();
    if (
      child.pid !== undefined &&
      !child.killed &&
      !exited &&
      child.exitCode === null &&
      child.signalCode === null
    ) {
      try {
        if (!child.kill("SIGTERM")) callbackFailed = true;
      } catch {
        callbackFailed = true;
      }
    }
  }
  function fail() {
    if (signal.aborted) return;
    stop();
    try {
      onFailure();
    } catch {
      callbackFailed = true;
    }
  }
  function data(chunk: unknown) {
    if (signal.aborted) return;
    try {
      guard(Buffer.isBuffer(chunk) && !answered);
      guard((proof ? !!expected : enrolled) && pending.length + chunk.length <= (proof ? 65 : 4096));
      pending = Buffer.concat([pending, chunk]);
      const end = pending.indexOf(10);
      if (end < 0) return;
      guard(end === pending.length - 1);
      const line = pending.subarray(0, end);
      if (!proof) {
        const record = parseLabRecord(line, completion);
        guard(record.run === prepared.run && record.bindings.length === 2);
        // 设备、公钥与申请仍由 retireWriter 在锁内对照本机登记，不能从这个帧认定。
        proof = record;
        completed.signal();
      } else {
        guard(expected && line.equals(Buffer.from(expected)));
        answered = true;
        returned.signal();
      }
      pending = Buffer.alloc(0);
    } catch {
      fail();
    }
  }

  function status(line: string) {
    if (line === "WAITING_FOR_LOCAL_REGISTRAR") {
      guard(!ready && !proof);
      ready = true;
      registrar.signal();
    } else if (stages.includes(line)) {
      // 阶段异常不代表移除已完成。独立核实停机和归属后仍要允许执行原移除握手。
      if (line !== stages[passed]) businessFailed = true;
      else ++passed;
    } else if (line.startsWith("ORIGIN_FAILED_")) businessFailed = true;
  }
  function diagnostics(chunk: unknown) {
    if (signal.aborted) return;
    try {
      guard(Buffer.isBuffer(chunk));
      // 两个流的块边界、到达顺序无关。不把普通日志拼成控制行。
      for (const c of chunk) {
        if (c === 10) {
          if (!skip) status(diag);
          diag = "";
          skip = false;
        } else if (!skip) {
          if (c < 32 || c > 126 || diag.length >= 64) skip = true;
          else diag += String.fromCharCode(c);
        }
      }
    } catch {
      fail();
    }
  }

  child.on("error", fail);
  for (const pipe of [child.stdin, child.stdout, child.stderr]) pipe.on("error", fail);
  child.stdout.on("data", data);
  child.stderr.on("data", diagnostics);
  child.stdout.once("end", () => {
    if (!answered || pending.length) fail();
  });
  child.once("exit", (code, killed) => {
    exited = true;
    // 73 只证明失败后的设备清理，不能给出业务成功或清卷许可。
    cleanExit = code === 0 && killed === null && closing;
    if (!cleanExit) fail();
  });
  child.once("close", (code, killed) => {
    if (
      !cleanExit ||
      code !== 0 ||
      killed !== null ||
      !answered ||
      !child.stdin.writableFinished ||
      !child.stdout.readableEnded ||
      !child.stderr.readableEnded ||
      pending.length ||
      diag.length ||
      skip ||
      businessFailed ||
      passed !== stages.length
    )
      fail();
    lifetime.removeEventListener("abort", stop);
    closed.signal();
  });
  lifetime.addEventListener("abort", stop, { once: true });
  if (lifetime.aborted) stop();
  else if (child.pid === undefined || child.killed || child.exitCode !== null || child.signalCode !== null)
    fail();

  function live(fence: LocalCheck) {
    lifetime.throwIfAborted();
    signal.throwIfAborted();
    check(fence);
    signal.throwIfAborted();
    lifetime.throwIfAborted();
  }
  const active = (fence: LocalCheck) => AbortSignal.any([signal, fence.signal, lifetime]);
  return {
    async ready(fence: LocalCheck, register: () => Promise<void>) {
      try {
        const deadline = active(fence);
        await whileActive(deadline, registrar.promise);
        live(fence);
        guard(!enrolled && !exited);
        await whileActive(deadline, register());
        live(fence);
        guard(!exited);
        enrolled = true;
      } catch {
        fail();
        throw Error("本轮登记启动未确认");
      }
    },
    async awaitCompletion(fence: LocalCheck) {
      live(fence);
      guard(enrolled && !expected && !exited);
      await whileActive(active(fence), completed.promise);
      live(fence);
      guard(proof && !pending.length && !expected && !exited);
    },
    completion() {
      signal.throwIfAborted();
      lifetime.throwIfAborted();
      guard(proof && !pending.length && (!exited || verified));
      return structuredClone(proof);
    },
    async removed(hash: string, fence: LocalCheck) {
      try {
        live(fence);
        guard(!expected && proof && !exited && !pending.length);
        expected = z.hash("sha256").parse(hash);
        const deadline = active(fence);
        child.stdin.write("REMOVED\n");
        await whileActive(deadline, returned.promise);
        live(fence);
        guard(answered && !exited);
        closing = true;
        child.stdin.end(expected + "\n");
        await whileActive(deadline, closed.promise);
        live(fence);
        guard(cleanExit && !callbackFailed);
        verified = true;
      } catch {
        fail();
        throw Error("本轮移除回读或执行器退出未确认");
      }
    },
    confirmed() {
      lifetime.throwIfAborted();
      signal.throwIfAborted();
      guard(verified);
    },
    stop,
    async drain() {
      if (!verified) stop();
      await closed.promise;
      guard(verified && !callbackFailed);
    }
  };
}
