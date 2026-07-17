/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：实现项目 Git 仓库初始化流程及其业务不变量。
 */

/**
 * GitRepoProvisioner 端口（§8.1）：project.create 的跨存储外部副作用——在 Gitea 建仓 / 失败时删孤儿仓。
 *
 * 这个端口让 ProjectService 不直接耦合 Gitea HTTP：service 只依赖这个窄接口，真实现 = A.11（GiteaClient adapter），
 * 测试注入 fake。类比 C 里先定 `.h` 接口、`.c` 实现各自演进。
 *
 * 跨存储位置（A.11-P1）：createRepo 在 UoW 的 `externalEffect` 钩子里执行（tx1 提交后、tx2 业务写之前），
 * PG 业务事务不在 Gitea HTTP 往返期间持有连接。建仓成功后若 tx2 回滚，Gitea 仓会留作孤儿，按失败语义分两路回收：
 *   - **createRepo 必须 create-or-get 幂等**：retryable 失败由同 key+hash 重试 reclaim → 重跑钩子 → 再次 createRepo
 *     复用同仓，故仓已存在必须视为成功、可重复调用不报错。
 *   - **deleteRepo 用于 final 失败的孤儿回收（#10）**：title_conflict 等 final 失败下同 key 重放不再跑钩子 → 仓永久
 *     孤儿，由 UoW 的 `compensateExternalEffect` best-effort 调 deleteRepo 删除。deleteRepo 必须幂等：仓不存在（404）
 *     视为已达目标 → 成功返回。
 */

export interface CreateRepoInput {
  // 仓库相对路径（projects.git_repo_path），形如 repos/{project_id}；由 ProjectService 确定性生成后传入。
  readonly gitRepoPath: string;
}

export interface DeleteRepoInput {
  // 待回收的孤儿仓相对路径（同 CreateRepoInput.gitRepoPath）；create 的 final 失败时由 UoW 补偿钩子传入。
  readonly gitRepoPath: string;
}

export interface GitRepoProvisioner {
  // 建仓：成功即返回（仓已建或已存在 create-or-get）；失败抛错 → UoW tx2 回滚 + markFailedRetryable（同 key 可重试）。
  createRepo(input: Readonly<CreateRepoInput>): Promise<void>;
  // 删孤儿仓（#10）：仅由 UoW 在 create 的 final 失败时 best-effort 调用，不参与正常成功路径。
  // 幂等——仓不存在（404）视为已删成功；抛错由 UoW 吞掉经 onBackgroundError 上报（不覆盖原始业务错误）。
  deleteRepo(input: Readonly<DeleteRepoInput>): Promise<void>;
}
