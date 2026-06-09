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
