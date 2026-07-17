/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：识别 PostgreSQL SQLSTATE 并转换为稳定仓储错误。
 */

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

// postgres.js 的 PostgresError 自带 `code`(SQLSTATE) 与 `constraint_name`；
// Drizzle 在部分版本会把原始错误包进 `cause`，故两层都探。
interface PgErrorShape {
  readonly code?: unknown;
  readonly constraint_name?: unknown;
  readonly cause?: unknown;
}

// 从错误（或其 cause 链）里取 SQLSTATE code 与约束名；非 PG 错误返回 null。
function readPgError(err: unknown): { code: string; constraint: string | undefined } | null {
  if (typeof err !== "object" || err === null) return null;
  const e = err as PgErrorShape;
  if (typeof e.code === "string") {
    return {
      code: e.code,
      constraint: typeof e.constraint_name === "string" ? e.constraint_name : undefined
    };
  }
  // 外层没有 SQLSTATE → 可能是 Drizzle 包裹层，下探 cause（原始 postgres.js 错误同时带 code + constraint_name）。
  if (e.cause !== undefined) return readPgError(e.cause);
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
  return constraintName === undefined || pg.constraint === constraintName;
}
