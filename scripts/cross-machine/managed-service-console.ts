/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：核准仅从本机已核实的终端发起，已停用、半完成或更换对象均不得重建。
 */
import { createInterface } from "node:readline/promises";
import { getAsset } from "node:sea";
import { digest } from "../native/package.ts";
import { exclusive } from "../remote/prepare.ts";
import { watchTermination } from "./batch-lifetime.ts";
import { pins } from "./batch-policy.ts";
import { parseLabRecord } from "./dedicated.ts";
import { guard } from "./lab.ts";
import type { LabPolicy } from "./lab-admission.ts";
import { preparedWriterIdentity } from "./managed-linux-identity.ts";
import { preparationSnapshot } from "./managed-linux-inspect.ts";
import { disableLocalWriter, inspectFirstApproval, sealFirstApproval } from "./managed-service-approval.ts";
import { requireFixedImage, requireServiceUnit, servicePaths } from "./managed-service-unit.ts";
import { installedSite } from "./managed-site-linux.ts";

// 传送身份的核对由固定程序执行。这里只接收本机核对函数，命令、传送件或受测
// 候选都不能给出替代摘要。未装配全部驱动的程序不得作为正式管理程序核准。
export function serviceMeasurement(mode: "approval" | "system", transfer: () => string) {
  const manager = requireFixedImage(mode === "system" ? "system" : "console");
  const installed = installedSite(servicePaths.config);
  return (policy: LabPolicy) => {
    const identity = installed.identity(policy);
    const writerKey = preparedWriterIdentity("/var/lib");
    guard(writerKey && identity.manager === manager);
    return {
      manager,
      runner: identity.runner,
      writerKey,
      unit: requireServiceUnit(mode),
      transfer: transfer()
    };
  };
}

function localIdle() {
  const p = parseLabRecord(new Uint8Array(getAsset("pins")), pins);
  const state = preparationSnapshot({ gate: p.gate, node: p.node, hostKey: p.slot.hostKey }, () => undefined);
  // 与身份准备不同，正式首次核准前须由本人退出短批和原登记组件。
  guard(!state.registrar);
  return state.checkpoint;
}

export async function writerConsole(transfer: () => string) {
  const image = requireFixedImage("console");
  const cancel = new AbortController();
  const done = watchTermination(cancel);
  const stop = () => {
    cancel.abort();
  };
  const reader = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  reader.on("SIGINT", stop);
  reader.once("close", stop);
  const signal = AbortSignal.any([cancel.signal, AbortSignal.timeout(120000)]);
  const recheck = () => {
    signal.throwIfAborted();
    guard(requireFixedImage("console") === image);
  };
  try {
    console.log("NM348 164 - LOCAL ONLY - PROGRAM SHA256", image);
    const action = await reader.question("CHECK, APPROVE or STOP: ", { signal });
    recheck();
    if (action === "STOP") {
      const observed = disableLocalWriter(servicePaths);
      console.log(observed ? "LOCAL STOP RECORDED - VERIFY DRAIN" : "LOCAL STOP RECORDED - NO LEDGER");
      return;
    }
    guard(action === "CHECK" || action === "APPROVE");
    const measure = serviceMeasurement("approval", transfer);
    const idle = () => {
      const value = localIdle();
      signal.throwIfAborted();
      return value;
    };
    const first = inspectFirstApproval(servicePaths, measure, idle);
    console.log("POLICY SHA256", digest(JSON.stringify(first.policy)));
    console.log("AUTHORITY SHA256", first.hash);
    console.log("GENERATION", first.policy.generation, "LIMITS 12 BATCHES, 48 RUNS, 8H / 8 RUNS PER BATCH");
    if (action === "CHECK") {
      console.log("CHECK OK - NO CHANGE");
      return;
    }
    // 只有最初显示的批准对象可以落盘。候选输入和对端请求不能触发此分支。
    const answer = await reader.question("Type AUTHORIZE 164 and the first 12 authority digits: ", {
      signal
    });
    guard(answer === "AUTHORIZE 164 " + first.hash.slice(0, 12));
    recheck();
    await exclusive(() => sealFirstApproval(servicePaths, first, measure, idle));
    console.log("LOCAL APPROVAL SEALED - SERVICE NOT STARTED");
  } finally {
    reader.off("SIGINT", stop);
    reader.off("close", stop);
    reader.close();
    done();
  }
}
