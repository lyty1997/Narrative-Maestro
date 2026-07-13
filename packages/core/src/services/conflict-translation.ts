/**
 * Repository 冲突（insert 唯一约束撞了）→ service facade `DomainError` 的翻译收敛点（§10 错误映射 / §8.1-§8.2）。
 *
 * 为什么收敛到一个 helper：createProject / patchProject / createChapter / publish / revert 五处 insert 路径
 * 原本各自手抄
 *   `catch (err) { if (err instanceof RepositoryConflictError && err.code === X) throw new DomainError(...); throw err; }`
 * 只为给冲突补 params（title / chapter_number / chapter_id）。重复五份 → 每新增一个带唯一索引的写都要再抄一遍；
 * 漏抄则 409 响应体丢 params（或忘了 rethrow 把别的错误吞掉）——维护成本 + 漂移风险（#14）。此处把「判类型 +
 * 匹配 repo 冲突码 → 抛等价 DomainError」这段易错逻辑收敛一处、单测锁定；不命中则**返回 void 交调用点 rethrow**。
 *
 * 为什么翻译**留在 service 边界**而非收敛到 UoW 的 `classifyFailure`：首次（非 replay）冲突请求的 HTTP 响应，
 * 由 `withIdempotentUnitOfWork` 外层 catch **原样 re-throw** 后交给 apps/api 全局 `onError` 映射，而 onError
 * 只认 `DomainError` / `AppError`（见 apps/api `domain-error-translator`）——放任 `RepositoryConflictError`
 * 冒泡会被当未预期错误吞成 500 而非 409。故 core 必须在此把它翻成 `DomainError`，让「首次经 onError」与
 * 「replay 经 classifyFailure」两条路径**同码同 params**。`classifyFailure` 里对 `RepositoryConflictError` 的
 * 分支是**防御网**（兜住任何漏翻译的确定性冲突归 final，避免 #8 式 retryable 重试风暴），非本翻译的主路径。
 *
 * 为什么 conflictCode 与 domainCode 分开传而非假定 1:1：publish 与 revert 都可能撞 `chapter.git_ref_conflict`
 * （同一唯一索引），但 revert 的错误面**不外露** git_ref_conflict（chapter-publish-spec §6.1），须改写成
 * `chapter.revision_conflict`。故签名允许两者不同。
 *
 * 为什么返回 `void` 而非 `never` + 内部 `throw err`：`throw err`（err 为 `unknown`）在非 catch-clause 位置会触发
 * ESLint `only-throw-error`；把 rethrow 留在调用点的 `throw err`（catch 绑定的直接 rethrow，规则接受）既 lint
 * 干净，又让编译器强制调用点补 rethrow——漏写则该变量 used-before-assigned 直接编译报错，堵住「忘 rethrow 吞错」。
 */
import type { ErrorCode, ErrorParams } from "@narrative-maestro/shared";

import { DomainError } from "../errors.ts";
import { RepositoryConflictError } from "../repositories/pg/errors.ts";

/**
 * 命中「预期的那一种」repo 冲突码时抛出等价 `DomainError`（终态，idempotencyFinal 默认 true → 同 key+hash
 * replay 原 409、不占 key 重试）；其余情形（别的冲突码、非冲突异常）**返回 void**，由调用点 `throw err` 原样上抛。
 *
 * @param err 捕获到的未知错误（catch 绑定）。
 * @param conflictCode repo 层稳定冲突码（如 `"project.title_conflict"`）。
 * @param domainCode 对外暴露的 domain 错误码；可与 conflictCode 不同（revert 改写场景）。
 * @param params 该 domain 错误码的 i18n 参数（由调用方据 command 构造）。
 */
export function translateRepositoryConflict(
  err: unknown,
  conflictCode: string,
  domainCode: ErrorCode,
  params: ErrorParams
): void {
  if (err instanceof RepositoryConflictError && err.code === conflictCode) {
    throw new DomainError(domainCode, { params });
  }
}
