/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：为两台测试来宾核验独立来源、执行代次、运行号与按阶段交接的签名回执。
 */
import { createPublicKey, sign, verify, type KeyObject } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { digest, versionNumber } from "../native/package.ts";
import { dedicatedSlot, parseLabRecord } from "./dedicated.ts";
import { guard, owner } from "./lab.ts";

const hash = z.hash("sha256");
const id = owner.shape.run;
const roles = ["controller", "native", "cross", "writer", "desktop"] as const;
type Role = (typeof roles)[number];
const publicKey = z.string().regex(/^[A-Za-z0-9_-]{59}$/u);
const unique = (values: readonly string[]): boolean => new Set(values).size === values.length;
const sid = z.string().regex(/^S-1-5-21-(?:[0-9]{1,10}-){3}[0-9]{1,10}$/u);
// 仅由受管程序从本机固定只读配置加载，绝不从传送请求里提取公钥或运行许可。
export const labPolicy = z
  .strictObject({
    campaign: id,
    generation: z.int().positive(),
    enabled: z.boolean(),
    keys: z.strictObject({
      controller: publicKey,
      native: publicKey,
      cross: publicKey,
      writer: publicKey,
      desktop: publicKey
    }),
    writerManager: hash,
    desktopManager: hash,
    writerRunner: hash,
    desktopRunner: hash,
    writerUid: z.literal(1001),
    windowsA: sid,
    windowsB: sid,
    revoked: z.array(hash).max(256)
  })
  .refine((p) => {
    if (p.windowsA === p.windowsB || !unique(Object.values(p.keys))) return false;
    try {
      for (const role of roles) unpackKey(p.keys[role]);
      return true;
    } catch {
      return false;
    }
  });
export type LabPolicy = z.infer<typeof labPolicy>;
const binding = { campaign: id, generation: z.int().positive() };
const inputs = z.strictObject({
  repository: z.literal("lyty1997/Narrative-Maestro"),
  commit: z.hash("sha1"),
  version: versionNumber,
  lock: hash,
  migrations: hash,
  adapter: hash
});
const common = { ...binding, source: inputs, tools: hash, package: hash };
const nativeBuild = z.strictObject(common);
const crossBuild = z.strictObject({ ...common, workbench: hash });
const request = z.strictObject({
  ...binding,
  batch: id,
  run: id,
  build: owner.shape.build,
  round: owner.shape.round,
  scenario: z.enum(["pairing", "workbench"]),
  slot: dedicatedSlot,
  nativeProof: hash,
  crossProof: hash,
  writerManager: hash,
  desktopManager: hash,
  writerRunner: hash,
  desktopRunner: hash
});
const actions = z.enum(["check", "query", "open", "reserve", "stage", "start", "retire", "collect", "stop"]);
export type LabAction = z.infer<typeof actions>;
const instruction = z.strictObject({ ...binding, run: id, request: hash, action: actions });
const receipt = z.strictObject({
  ...binding,
  run: id,
  request: hash,
  action: actions,
  command: hash,
  result: z.enum(["accepted", "done", "denied", "hold", "stopped"]),
  evidence: hash
});
const documents = {
  native: nativeBuild,
  cross: crossBuild,
  controller: request,
  command: instruction,
  writer: receipt,
  desktop: receipt
};
type Kind = keyof typeof documents;
type Claim<K extends Kind> = z.infer<(typeof documents)[K]>;
const signed = z.strictObject({
  payload: z.string().min(2).max(8192),
  signature: z.string().regex(/^[A-Za-z0-9_-]{86}$/u)
});
export { signed as signedLabRecord };
export type SignedLabRecord = z.infer<typeof signed>;
const evidence = z.strictObject({ native: signed, cross: signed, controller: signed, command: signed });
export type LabEvidence = z.infer<typeof evidence>;

// 转送器只按清单声明分配等待时间。命令归属和签名仍由 verifyLabOperation 核实。
export function declaredAction(command: SignedLabRecord) {
  return parseLabRecord(Buffer.from(command.payload), instruction).action;
}

function bytes(kind: Kind, payload: string): Buffer {
  return Buffer.from("nm348-lab/v1/" + kind + "\n" + payload, "utf8");
}
function unpackKey(key: string): KeyObject {
  const der = Buffer.from(key, "base64url");
  const pub = createPublicKey({ key: der, format: "der", type: "spki" });
  guard(
    pub.asymmetricKeyType === "ed25519" &&
      pub.export({ format: "der", type: "spki" }).toString("base64url") === key
  );
  return pub;
}

// 仅接受本角色的封闭字段，避免将构建端变成任意数据的签名服务。
export function signLabRecord<K extends Kind>(kind: K, input: Claim<K>, key: KeyObject): SignedLabRecord {
  guard(key.type === "private" && key.asymmetricKeyType === "ed25519");
  const payload = JSON.stringify(documents[kind].parse(input));
  return signed.parse({ payload, signature: sign(null, bytes(kind, payload), key).toString("base64url") });
}
export function proofHash(input: SignedLabRecord): string {
  return digest(JSON.stringify(signed.parse(input)));
}
function authenticate<K extends Kind>(
  policy: LabPolicy,
  kind: K,
  doc: SignedLabRecord,
  schema: z.ZodType<Claim<K>>
): Claim<K> {
  const who: Role = kind === "command" ? "controller" : kind;
  const record = signed.parse(doc);
  const sig = Buffer.from(record.signature, "base64url");
  guard(sig.toString("base64url") === record.signature);
  guard(verify(null, bytes(kind, record.payload), unpackKey(policy.keys[who]), sig));
  const value = parseLabRecord(Buffer.from(record.payload), schema);
  guard(
    JSON.stringify(value) === record.payload &&
      value.campaign === policy.campaign &&
      value.generation === policy.generation
  );
  return value;
}

export interface VerifiedLabOperation {
  readonly claim: Claim<"controller">;
  readonly commit: string;
  readonly action: LabAction;
  readonly requestHash: string;
  readonly commandHash: string;
  readonly workbench: string;
}
export function candidateId(c: Pick<VerifiedLabOperation["claim"], "nativeProof" | "crossProof">) {
  return digest(JSON.stringify([c.nativeProof, c.crossProof]));
}

// 只核验请求的归属。返回值不代表已扣账，也不能替代本机停用检查和实际文件核验。
export function verifyLabOperation(local: LabPolicy, raw: Uint8Array): VerifiedLabOperation {
  const p = labPolicy.parse(local);
  const e = parseLabRecord(raw, evidence);
  const claim = authenticate(p, "controller", e.controller, request);
  const c = authenticate(p, "command", e.command, instruction);
  const requestHash = proofHash(e.controller);
  guard(c.request === requestHash && c.run === claim.run && claim.slot.slot === claim.run);
  const first = authenticate(p, "native", e.native, nativeBuild);
  const second = authenticate(p, "cross", e.cross, crossBuild);
  guard(claim.nativeProof === proofHash(e.native) && claim.crossProof === proofHash(e.cross));
  guard(isDeepStrictEqual(first.source, second.source) && first.source.version === claim.slot.version);
  guard(first.package === claim.slot.packages.windows && second.package === claim.slot.packages.linux);
  guard(
    claim.writerManager === p.writerManager &&
      claim.desktopManager === p.desktopManager &&
      claim.writerRunner === p.writerRunner &&
      claim.desktopRunner === p.desktopRunner
  );
  const inactive =
    !p.enabled ||
    [
      requestHash,
      candidateId(claim),
      claim.nativeProof,
      claim.crossProof,
      first.package,
      second.package,
      second.workbench
    ].some((h) => p.revoked.includes(h));
  if (inactive) guard(c.action === "stop" || c.action === "query");
  return {
    claim,
    commit: first.source.commit,
    action: c.action,
    requestHash,
    commandHash: proofHash(e.command),
    workbench: second.workbench
  };
}

export function verifyLabReceipt(
  local: LabPolicy,
  issuer: "writer" | "desktop",
  record: SignedLabRecord,
  operation: VerifiedLabOperation
): Claim<"writer"> {
  const p = labPolicy.parse(local);
  const r = authenticate(p, issuer, record, receipt);
  guard(
    r.run === operation.claim.run &&
      r.request === operation.requestHash &&
      r.action === operation.action &&
      r.command === operation.commandHash
  );
  return r;
}

// 签名内绑定剩余时长，不需要知道对方的绝对时间。接收端从发出本次核对前扣除整段耗时。
export interface ControllerCheck {
  readonly proof: SignedLabRecord;
  readonly remainingMs: number;
}
export function checkedWindow(request: string, remainingMs: number) {
  guard(Number.isSafeInteger(remainingMs) && remainingMs > 0 && remainingMs <= 8 * 3600000);
  return digest(JSON.stringify([request, remainingMs]));
}
// check 仍使用已登记的固定指令结构。请求摘要绑定当次核对对象，不能作为业务指令使用。
export function verifyControllerCheck(
  local: LabPolicy,
  record: SignedLabRecord,
  run: string,
  expected: string
) {
  const check = authenticate(labPolicy.parse(local), "command", record, instruction);
  guard(check.run === run && check.action === "check" && check.request === expected);
}
