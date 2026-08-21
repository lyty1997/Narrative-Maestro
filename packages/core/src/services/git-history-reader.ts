/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：实现Git 章节历史读取流程及其业务不变量。
 */

/**
 * GitHistoryReader 端口（A.11-P4 / chapter-publish-spec §5.1）：读章节文件在 Gitea 仓库里的「commit 历史 message」。
 *
 * 与 GitRepoProvisioner（建仓）/ GitContentStore（读/提交单文件）并列为第三个**窄端口**——按消费者切分：
 * 版本读（listVersions / getVersion 的 message）才需要 commit 历史，publish 钩子用不到。真实现仍是同一个
 * GiteaClient（createGiteaClient 返回三端口交集），消费方各自只依赖自己需要的方法（类比 C 把大头文件拆成职责单一的小 `.h`）。
 *
 * 为何只取 message：commit message 是 git 权威信息（D5），与 PG chapter_versions 行的 source/author/sha/created_at
 * 互补——版本资源 = PG 行（元数据）+ Gitea message。正文（content）走 GitContentStore.getFile，不在本端口。
 *
 * 错误约定：网络失败 / 非预期状态码（含 5xx）一律抛错——由 service 层映射成 `gitea.unavailable`(503)。
 * token 绝不进日志/错误体（在 Authorization header，不进 URL/message）。
 */

// 单个 commit 的最小元数据（本端口只关心 sha 与 message）。
export interface GitCommitMeta {
  // commit SHA（与 chapter_versions.git_ref 对齐，用于回填映射）。
  readonly sha: string;
  // commit message（git-governance §2 的 `[source] verb: ...` 文案，发布/回退时由 service 构造后提交）。
  readonly message: string;
}

// listCommits 查询：ref = 历史起点（分支名或 commit sha）；limit = 取多少条（从 ref 往历史方向）。
export interface GitCommitQuery {
  // 历史起点：listVersions 传本页最新版本的 sha（深页正确，§5.1-2）；取单 commit message 传该 sha + limit 1。
  readonly ref: string;
  // 逻辑返回上限；可超过 Gitea 单页上限，适配器负责分页兑现。调用方按页大小 + 孤儿缓冲设置。
  readonly limit: number;
}

export interface GitHistoryReader {
  // 列出从 ref 起、改动 filePath 的 commit（时间倒序），仅返回 {sha, message}。
  // 用途：① listVersions 按本页 sha 拼 message；② getVersion 取单 commit message（ref=该 sha, limit=1）。
  // 仓/文件/ref 不存在时返回空数组（service 据 PG 行是否存在决定 not_found 语义）；网络/5xx 抛错。
  listCommits(
    gitRepoPath: string,
    filePath: string,
    query: Readonly<GitCommitQuery>,
    options?: Readonly<{ readonly executionSignal?: AbortSignal }>
  ): Promise<readonly GitCommitMeta[]>;
}
