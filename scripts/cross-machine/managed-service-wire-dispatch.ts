/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：原清单、原件收取、当轮问答和完整回收按不同阶段受理，共享同一固定服务和停止信号。
 */

import { lstatSync } from "node:fs";
import { join } from "node:path";
import { Readable } from "node:stream";
import { isDeepStrictEqual } from "node:util";
import { guard } from "./lab.ts";
import { labPolicy, verifyLabOperation, type LabPolicy } from "./lab-admission.ts";
import type { ConfirmDispatch } from "./managed-writer-release.ts";
import type { FramedEntry } from "./managed-service-entry-channel.ts";
import { dispatchEntry, type EntryRoutes } from "./managed-service-entry-envelope.ts";
import { receiptOperations } from "./managed-service-receipt.ts";
import { sealWorkbench } from "./managed-service-receipt-supply.ts";
import { servicePaths } from "./managed-service-unit.ts";
import type { WriterAdmission } from "./managed-service-wire-admission.ts";
import { controllerAnswer, decodeWire, encodeWire, workbenchLimit } from "./managed-service-wire-format.ts";
import { verifyLedgerSnapshot } from "./managed-service-wire-status.ts";

type Actions = Parameters<typeof receiptOperations>[0];
type Routes = EntryRoutes & Partial<Actions>;

// 每次持有服务生命周期锁只构造一次，同一时刻最多一份输入占用暂存区。
export function wireDispatch(routes: Routes, current: () => LabPolicy, gate: WriterAdmission) {
  let receiving = false;
  async function legacy(raw: Buffer, active: AbortSignal) {
    active.throwIfAborted();
    const op = verifyLabOperation(current(), raw);
    if (receiving) guard(op.action === "stop" || op.action === "query");
    if (op.action === "open" || op.action === "reserve" || op.action === "stop") gate.require(op);
    active.throwIfAborted();
    return dispatchEntry(raw, routes, current, active);
  }
  const framed: FramedEntry = async (request, reader, send, window) => {
    const raw = Buffer.from(JSON.stringify(request.raw));
    const { signal } = window;
    function policy() {
      window.check();
      const local = current();
      window.check();
      return local;
    }
    guard(!receiving);
    if (request.op === "check") {
      const local = labPolicy.parse(policy());
      if (verifyLabOperation(local, raw).action === "check") {
        const answer = gate.snapshot(raw, request.nonce);
        verifyLedgerSnapshot(local, raw, request.nonce, answer);
        guard(isDeepStrictEqual(local, policy()));
        window.check();
        return encodeWire(answer);
      }
    }
    if (request.op === "supply") {
      guard(gate);
      const op = verifyLabOperation(policy(), raw);
      guard(op.action === "stage");
      receiving = true;
      let pending = false;
      try {
        const permit = gate.admit(raw, window.check);
        pending = !permit.cached;
        guard(permit.command === op.commandHash);
        function check() {
          window.check();
          permit.check();
          window.check();
        }
        async function* payload(bytes: number) {
          let last = performance.now();
          for await (const data of reader.body(bytes, signal)) {
            window.check();
            if (performance.now() - last >= 1000) {
              check();
              last = performance.now();
            }
            yield data;
          }
        }
        const result = await sealWorkbench(raw, {
          command: op.commandHash,
          bytes: request.bytes,
          limit: workbenchLimit,
          signal,
          check,
          receiving: true,
          cached: permit.cached,
          open: () => Readable.from(payload(request.bytes), { objectMode: false, highWaterMark: 65536 })
        });
        permit.complete();
        pending = false;
        window.check();
        return encodeWire(result);
      } catch (error) {
        // 暂存文件不能证明已完整移交，禁止收下一轮或由网络请求删除它。
        const path = join(servicePaths.base, "candidates", ".incoming");
        let preserved = true;
        try {
          preserved = !!lstatSync(path, { throwIfNoEntry: false });
        } finally {
          if (preserved || pending) gate.hold();
        }
        throw error;
      } finally {
        receiving = false;
      }
    }
    const { check, stage, start, finish } = routes;
    guard(check && stage && start && finish);
    if (request.op === "stage" || request.op === "start") {
      const op = verifyLabOperation(policy(), raw);
      guard(op.action === request.op && gate);
      gate.require(op);
    }
    const secured = receiptOperations(
      {
        check: check.bind(routes),
        stage: stage.bind(routes),
        start: start.bind(routes),
        finish: finish.bind(routes)
      },
      policy,
      signal,
      window.check
    );
    const confirm: ConfirmDispatch = async (nonce, writer, deadline) => {
      window.check();
      reader.clear();
      await send(encodeWire({ nonce, writer }));
      const response = decodeWire(await reader.line(deadline), controllerAnswer);
      await reader.confirmOpen(deadline);
      window.check();
      return response;
    };
    switch (request.op) {
      case "check":
        return encodeWire(secured.check(raw, request.nonce));
      case "stage":
        return encodeWire(await secured.stage(raw, confirm));
      case "start":
        return encodeWire(
          await secured.start(raw, Buffer.from(JSON.stringify(request.stage)), request.desktop, confirm)
        );
      case "finish":
        return encodeWire(secured.finish(raw, request.evidence));
    }
  };
  return { legacy, framed };
}
