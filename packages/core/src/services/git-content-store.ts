/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：实现Git 章节内容存储流程及其业务不变量。
 */

/**
 * GitContentStore 端口（A.11-P2 / chapter-publish-spec §4.1）：章节正文在 Gitea 仓库里的「读单文件 + 幂等提交单文件」。
 *
 * 与 GitRepoProvisioner（建仓，项目级）分属两个**窄端口**——按消费者切分：ProjectService 只要建仓，
 * ChapterService 的 publish 钩子只要读/提交文件。真实现是同一个 GiteaClient（createGiteaClient 返回二者交集），
 * 但消费方各自只依赖自己需要的方法（类比 C 里把大头文件拆成职责单一的小 `.h`，谁用谁包含）。
 *
 * filePath 由调用方（P3 钩子）按 `chapters/v{vol:02d}/ch{num:03d}.md` 规则构造后传入；本端口不关心章节语义，只搬文件。
 * 错误约定：网络失败 / 非预期状态码（含 5xx、PUT 的 409 blob 冲突）一律抛错——由 service 层映射成 `gitea.unavailable`(503)
 * 或对应错误码（P3）。token 绝不进日志/错误体（在 Authorization header，不进 URL/message）。
 */

// getFile 命中时的返回。三字段都来自 Gitea contents API：
export interface GetFileResult {
  // 文件正文（已从 base64 解码成 UTF-8 文本）。
  readonly content: string;
  // blob sha（contents API 的 `sha`）——更新文件时作 PUT 的乐观锁（Gitea 要求带当前 blob sha 才允许覆盖）。
  readonly blobSha: string;
  // **最后改动本文件**的 commit sha（contents API 的 `last_commit_sha`），非分支 HEAD（D12 / review #4：
  // 本项目一仓多文件，分支 HEAD 可能是别章节的 commit）。content_hash 命中复用时复用的就是它。
  readonly lastCommitSha: string;
}

// commit author（作者）：用户显示名 + 内部邮箱（git-governance §2）。committer（提交者）由实现固定为平台账号，不在入参。
export interface CommitAuthor {
  readonly name: string;
  readonly email: string;
}

export interface CommitFileInput {
  // 仓库相对路径（projects.git_repo_path），形如 repos/{project_id}；实现据末段映射 org+repo。
  readonly gitRepoPath: string;
  // 仓内文件路径，形如 chapters/v01/ch001.md。
  readonly filePath: string;
  // 待提交的新正文（UTF-8）。
  readonly content: string;
  // 新正文的 content_hash（= sha256Hex(content)，由调用方用 content-hash.ts 预算）。实现读当前文件正文算 hash
  // 与此比对：相等 ⇒ 内容未变 ⇒ 复用既有 commit、不发起 PUT（content_hash 幂等，§4.1 D3）。
  readonly contentHash: string;
  // commit message（git-governance §2 的 `[source] verb: ...` 格式由调用方构造）。
  readonly message: string;
  // commit author（committer 由实现固定为 narrative-maestro <noreply@nm.local>）。
  readonly author: CommitAuthor;
  // Writer 自动提交必须显式携带任务开始时捕获的 file lastCommitSha（首发为 null）。属性缺省仅供既有
  // publish/revert 路径沿用旧语义；一旦提供，adapter 必须在 content-hash 复用短路前先校验。
  readonly expectedBaseGitRef?: string | null;
  // 目标分支，缺省 "main"。
  readonly branch?: string;
}

export interface CommitFileResult {
  // 始终指向**本章节文件**的 commit sha：新建/更新时是新 commit sha；复用时是既有文件的 lastCommitSha。
  readonly sha: string;
  // true = 正文与当前文件一致、未发起 PUT（复用既有 commit）；false = 实际产生了新 commit（新建或更新）。
  readonly reused: boolean;
  // **commit 前**本文件的正文长度（= 实现内部为判 content_hash 而读的那次 getFile 的 content.length）；
  // 文件不存在（首发）= null。把这次读到的长度顺带带出，让调用方算 change_size（新正文长度 − previousContentLength）
  // 时**复用同一次读**、无需再单独读一遍 HEAD（消除 publish/revert 钩子的双读，code review #9/#10）。
  // 注：reused 时本文件正文 == 新正文（这正是 content_hash 命中的原因）→ previousContentLength == 新正文长度、
  // 据此算出的 change_size 恒为 0，会谎报「无变化」，故调用方在 reused 时丢弃此差值、记 null（见 chapter-service #3）。
  readonly previousContentLength: number | null;
}

export interface GitRequestOptions {
  /** 仅任务执行层传入；浏览器断开不得传播到这里。 */
  readonly executionSignal?: AbortSignal;
}

export interface GitContentStore {
  // 读单文件。命中返回 {content, blobSha, lastCommitSha}；文件不存在（404）返回 null（首次发布场景）；
  // 其余非 2xx / 网络失败抛错。ref = 分支名或 commit sha（如 "main"）。
  getFile(
    gitRepoPath: string,
    filePath: string,
    ref: string,
    options?: Readonly<GitRequestOptions>
  ): Promise<GetFileResult | null>;
  // 幂等提交单文件：内容未变则复用既有 commit（reused=true），否则新建/更新文件产生新 commit。
  commitFile(
    input: Readonly<CommitFileInput>,
    options?: Readonly<GitRequestOptions>
  ): Promise<CommitFileResult>;
}

/** expected-base 不符或 GET→PUT/POST 窗口发生 blob/file 竞争；调用方映射为 chapter.git_ref_conflict。 */
export class GitContentConflictError extends Error {
  constructor(
    readonly expectedBaseGitRef: string | null,
    readonly actualBaseGitRef: string | null,
    cause?: unknown
  ) {
    super(
      `Gitea 章节文件基线冲突：expected=${expectedBaseGitRef ?? "<null>"}, actual=${actualBaseGitRef ?? "<null>"}`,
      cause === undefined ? undefined : { cause }
    );
    this.name = "GitContentConflictError";
  }
}
