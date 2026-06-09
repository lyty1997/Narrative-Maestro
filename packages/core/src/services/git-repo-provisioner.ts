/**
 * GitRepoProvisioner 端口（§8.1）：project.create 的跨存储外部副作用——在 Gitea 建仓。
 *
 * 这个端口让 ProjectService 不直接耦合 Gitea HTTP：service 只依赖这个窄接口，真实现 = A.11（GiteaClient adapter），
 * 本切片测试注入 fake（瞬时成功）。类比 C 里先定 `.h` 接口、`.c` 实现各自演进。
 *
 * 幂等要求（务必由 A.11 实现满足，契约 §8.1）：createRepo 必须 create-or-get 幂等。
 * 原因：UoW 的 tx2 在 createRepo 成功后，若后续 insertProject / append 失败回滚，Gitea 仓会留作孤儿；
 * 同 key + 同 hash 的重试会 reclaim → 重入 tx2 → 再次调用 createRepo，故实现必须可重复调用不报错（仓已存在视为成功）。
 */

export interface CreateRepoInput {
  // 仓库相对路径（projects.git_repo_path），形如 repos/{project_id}；由 ProjectService 确定性生成后传入。
  readonly gitRepoPath: string;
}

export interface GitRepoProvisioner {
  // 成功即返回（仓已建或已存在）；失败抛错 → UoW tx2 回滚 + markFailedRetryable（同 key 可重试）。
  createRepo(input: Readonly<CreateRepoInput>): Promise<void>;
}
