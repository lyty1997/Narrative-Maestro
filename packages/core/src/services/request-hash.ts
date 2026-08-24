/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：规范化幂等命令并计算稳定请求哈希。
 */

/**
 * request_hash 计算（§7.1）。
 *
 * `request_hash = sha256(operationType + NUL + canonical_json(commandInput))`，由 service 用 **domain 量** 计算
 * （path 参数已并入强类型 command 字段，无需 route 字符串）。不纳入 hash：任何 HTTP header（X-Trace-Id /
 * X-Request-Id / X-CSRF-Token）、cookie、Idempotency-Key 自身。
 *
 * 为什么需要 canonical（规范化）：同一份业务参数，字段书写顺序可能不同（`{a,b}` vs `{b,a}`），但语义相同，
 * 必须产出**同一个** hash——否则同 key 重试会误判 request_hash 冲突。故递归按对象 key 升序序列化。
 *
 * core 是后端专用包，可用 node:crypto（shared/id.ts 用 Web Crypto 是为前端 bundle 不带 node 内置模块，core 无此约束）。
 */
import { createHash } from "node:crypto";

import type { OperationType } from "@narrative-maestro/shared";
import { canonicalJson } from "./json-semantics.ts";

/**
 * 计算 request_hash（小写 hex sha256）。operationType 与 canonical_json 之间插入 NUL 分隔，
 * 杜绝前缀歧义（如 op="ab"+json="c" 与 op="a"+json="bc" 串接后相同）。服务端单点计算，无需与他方对齐字节。
 */
export function computeRequestHash(operationType: OperationType, commandInput: unknown): string {
  return computeScopedRequestHash(operationType, commandInput);
}

/** Ephemeral 业务可使用不进入持久 OperationType 的内部 scope，但沿用相同 canonical 字节口径。 */
export function computeScopedRequestHash(scope: string, commandInput: unknown): string {
  if (scope.length === 0) throw new RangeError("request hash scope 不得为空");
  return createHash("sha256")
    .update(scope)
    .update("\u0000")
    .update(canonicalJson(commandInput))
    .digest("hex");
}
