/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：识别 PostgreSQL SQLSTATE 并转换为稳定仓储错误。
 */

import { DrizzleQueryError } from "drizzle-orm/errors";
import postgres from "postgres";

/**
 * Repository 层冲突错误：携带稳定 error code，由 service 映射成 AppError + HTTP 状态（§10）。
 * M1 暂用轻量类；AppError 基类落地（A.06/A.07）后可改为继承它。
 *
 * 说明：多数「冲突」由 Repository 返回 null 表达（如 updateChapterStatus / publishGitRef），service 再读现状定错误码；
 * 仅 saveDraft 因接口返回非空 DraftSaveResult、无 null 档，故草稿锁冲突只能抛错。
 */
export class RepositoryConflictError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "RepositoryConflictError";
    this.code = code;
  }
}

export class DraftRevisionConflictError extends RepositoryConflictError {
  constructor(message = "草稿版本冲突：expectedDraftRevision 与当前不符") {
    super("chapter.draft_revision_conflict", message);
    this.name = "DraftRevisionConflictError";
  }
}

// ── 唯一约束冲突探测（INSERT 路径）─────────────────────────────────────────────
// 多数冲突由 Repository 返回 null 表达（update/publish），但 INSERT 没有 null 档：唯一约束撞了只能由驱动抛错。
// 这里把 PG 的 SQLSTATE 23505（unique_violation）+ 约束名识别出来，让 insert* 转成稳定的 RepositoryConflictError，
// 再由 service 映射成 DomainError（如 project.title_conflict / chapter.number_conflict）。

// 只有来自 PG 的错误携带 SQLSTATE。连接层的 EPIPE 等 code 也可能恰好是五个字符。
function readPgError(err: unknown): postgres.PostgresError | null {
  const seen = new Set<Error>();
  while (err instanceof Error && !seen.has(err)) {
    if (err instanceof postgres.PostgresError) return err;
    seen.add(err);
    err = err.cause;
  }
  return null;
}

export function isCheckViolation(err: unknown, name: string): boolean {
  const pg = readPgError(err);
  return pg?.code === "23514" && pg.constraint_name === name;
}

export function isInsufficientPrivilege(err: unknown): boolean {
  return readPgError(err)?.code === "42501";
}

/** 驱动会把绑定值写进 message 和 stack，日志只能使用白名单动词及 SQLSTATE。 */
export function databaseErrorDiagnostic(error: unknown): { db_operation: string; sqlstate?: string } | null {
  const seen = new Set<Error>();
  const pending = [error];
  while (pending.length > 0) {
    const err = pending.pop();
    if (!(err instanceof Error) || seen.has(err)) continue;
    seen.add(err);
    if (err instanceof DrizzleQueryError || err instanceof postgres.PostgresError) {
      const pg = readPgError(err);
      const verb =
        err instanceof DrizzleQueryError
          ? /^\s*(select|insert|update|delete|with)\b/i.exec(err.query)?.[1]
          : undefined;
      const sqlstate = pg !== null && /^[0-9A-Z]{5}$/.test(pg.code) ? pg.code : undefined;
      return {
        db_operation: verb?.toUpperCase() ?? "QUERY",
        ...(sqlstate === undefined ? {} : { sqlstate })
      };
    }
    if (err.cause !== undefined) pending.push(err.cause);
    if (err instanceof AggregateError) for (const cause of err.errors) pending.push(cause);
  }
  return null;
}

/**
 * 唯一约束冲突（SQLSTATE 23505）判定；传 `constraintName` 时进一步限定到具体约束/索引，
 * 避免「同表多个唯一约束」误判（如 projects 既有 title 唯一又有 git_repo_path 唯一）。
 */
export function isUniqueViolation(err: unknown, constraintName?: string): boolean {
  // pg 为 null 时 pg?.code 是 undefined，同样 !== "23505"；过了这道守卫 TS 把 pg 收窄为非空。
  const pg = readPgError(err);
  if (pg?.code !== "23505") return false;
  return constraintName === undefined || pg.constraint_name === constraintName;
}
