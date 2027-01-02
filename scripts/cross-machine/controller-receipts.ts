/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：控制端独占保留原始预扣回执与结算帧。重开仅验原件，残缺或冲突不重建。
 */
import { closeSync, fstatSync, fsyncSync, lstatSync, openSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { checkedBytes, directory, sameFile } from "../native/files.ts";
import { parseLabRecord } from "./dedicated.ts";
import { guard } from "./lab.ts";
import {
  verifyLabOperation,
  verifyLabReceipt,
  type LabPolicy,
  type SignedLabRecord
} from "./lab-admission.ts";
import { type CleanupEvidence, verifiedCleanup } from "./lab-soak.ts";
import { entryEvidence, entryOutput } from "./managed-service-entry-envelope.ts";
import { decodeWire, encodeWire, wireRequest } from "./managed-service-wire-format.ts";

export function controllerReceipts(base: string) {
  const root = directory(join(directory(base), "lab-controller"));
  const original = lstatSync(root, { bigint: true });
  function check() {
    const now = lstatSync(directory(root), { bigint: true });
    guard(now.dev === original.dev && now.ino === original.ino && now.birthtimeNs === original.birthtimeNs);
  }
  function write(path: string, bytes: Buffer) {
    check();
    const fd = openSync(path, "wx", 0o600);
    try {
      const info = fstatSync(fd);
      writeFileSync(fd, bytes);
      fsyncSync(fd);
      if (process.platform !== "win32") {
        const dir = openSync(root, "r");
        try {
          fsyncSync(dir);
        } finally {
          closeSync(dir);
        }
      }
      check();
      guard(checkedBytes(path).equals(bytes) && sameFile(info, lstatSync(path)));
    } finally {
      closeSync(fd);
    }
  }
  return (local: LabPolicy, raw: Uint8Array, collect: Uint8Array) => {
    const op = verifyLabOperation(local, raw);
    const end = verifyLabOperation(local, collect);
    guard(op.action === "reserve" && end.action === "collect" && end.requestHash === op.requestHash);
    const claim = join(root, op.claim.run + ".reserve");
    const finish = join(root, op.claim.run + ".finish");
    function receipt() {
      check();
      const result = entryOutput(checkedBytes(claim));
      guard("proof" in result && result.fresh);
      const signed = verifyLabReceipt(local, "writer", result.proof, op);
      guard(signed.result === "accepted");
      check();
      return signed.evidence;
    }
    return {
      reserve(proof: SignedLabRecord) {
        guard(verifyLabReceipt(local, "writer", proof, op).result === "accepted");
        write(claim, Buffer.from(JSON.stringify({ fresh: true, proof })));
        return receipt();
      },
      save(evidence: CleanupEvidence, checkpoint: string) {
        guard(receipt() === checkpoint);
        verifiedCleanup(local, collect, evidence);
        write(
          finish,
          encodeWire(
            wireRequest.parse({ op: "finish", raw: parseLabRecord(collect, entryEvidence), evidence })
          )
        );
      },
      read(checkpoint: string) {
        guard(receipt() === checkpoint);
        const frame = decodeWire(checkedBytes(finish), wireRequest);
        guard(
          frame.op === "finish" &&
            verifyLabOperation(local, Buffer.from(JSON.stringify(frame.raw))).commandHash === end.commandHash
        );
        verifiedCleanup(local, collect, frame.evidence);
        check();
        return frame.evidence;
      }
    };
  };
}
