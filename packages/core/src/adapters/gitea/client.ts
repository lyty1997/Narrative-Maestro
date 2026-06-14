/**
 * GiteaClient：GitRepoProvisioner 端口（services/git-repo-provisioner.ts）的真实现（A.11 createRepo 切片）。
 *
 * 角色：ProjectService 建项目时要在 Gitea 同步建一个仓库存章节正文。本 client 把端口的窄方法 createRepo
 * 翻译成一次 Gitea HTTP API 调用，让 ProjectService 不直接耦合 Gitea（类比 C 里 `.c` 实现 `.h` 接口）。
 *
 * 命名映射（git-governance §1，决策 Option A）：内部路径 `git_repo_path = repos/{project_uuid}` →
 * owner = 配置的 org（nm-platform）、repo 名 = 路径末段（project_uuid，全局唯一 UUIDv7）。
 *
 * 幂等（端口契约 §8.1）：createRepo 必须 create-or-get 幂等。UoW 的 tx2 在 createRepo 成功后若后续
 * insertProject/append 失败回滚，Gitea 仓会留作孤儿；同 key+hash 的重试 reclaim → 重入 tx2 → 再次调用
 * createRepo，故「仓已存在（409）」必须视为成功而非报错。repo 名是全局唯一 UUIDv7、org 固定，故 409
 * 可靠地表示「正是这个仓已存在」，不会误判成别人的同名仓。
 */
import type { GitRepoProvisioner } from "../../services/git-repo-provisioner.ts";

export interface GiteaConfig {
  readonly baseUrl: string; // 形如 http://127.0.0.1:3001（不含末尾斜杠也可，内部会规整）
  readonly token: string; // 平台 admin 个人访问令牌；绝不入日志/响应体
  readonly org: string; // 承载仓库的 org（owner）
  readonly timeoutMs?: number; // 单次请求超时；缺省 10s
}

const DEFAULT_TIMEOUT_MS = 10_000;

// 从 git_repo_path 取末段作为 Gitea repo 名。`repos/{projectId}` → `{projectId}`。
function extractRepoName(gitRepoPath: string): string {
  const segments = gitRepoPath.split("/").filter((segment) => segment.length > 0);
  const last = segments.at(-1); // noUncheckedIndexedAccess：at(-1) 返回 string | undefined
  if (last === undefined) {
    throw new Error(`非法 git_repo_path（无有效末段）：${gitRepoPath}`);
  }
  return last;
}

// 读响应体首部分供排障（截断防超大 body）；读失败不二次抛错，只回占位串。
async function safeReadText(response: Response): Promise<string> {
  try {
    const text = await response.text();
    return text.slice(0, 500);
  } catch {
    return "<无法读取响应体>";
  }
}

export function createGiteaClient(config: Readonly<GiteaConfig>): GitRepoProvisioner {
  const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  // 规整 baseUrl：去掉末尾斜杠，避免拼出 `//api/...`。
  const base = config.baseUrl.replace(/\/+$/, "");

  return {
    async createRepo(input): Promise<void> {
      const repoName = extractRepoName(input.gitRepoPath);
      const url = `${base}/api/v1/orgs/${encodeURIComponent(config.org)}/repos`;

      // AbortController：网络请求必须可取消 + 超时兜底（资源安全规范），避免 fetch 永久挂起拖死在途事务。
      const controller = new AbortController();
      const timer = setTimeout(() => {
        controller.abort();
      }, timeoutMs);

      let response: Response;
      try {
        response = await fetch(url, {
          method: "POST",
          headers: {
            // Gitea 个人访问令牌走 `Authorization: token <token>`（非 Bearer）。
            authorization: `token ${config.token}`,
            "content-type": "application/json",
            accept: "application/json"
          },
          body: JSON.stringify({
            name: repoName,
            private: true,
            auto_init: true, // 初始化 README.md + 默认分支（git-governance §1）
            default_branch: "main"
          }),
          signal: controller.signal
        });
      } catch (err) {
        // 网络层失败（连接拒绝 / DNS / 超时 abort）→ 抛错：UoW tx2 回滚 + markFailedRetryable（同 key 可重试）。
        throw new Error(`Gitea createRepo 网络失败：repo=${repoName}`, { cause: err });
      } finally {
        // 无论成功/失败都清理定时器（资源安全：setTimeout 必须在作用域结束时清理）。
        clearTimeout(timer);
      }

      // 201 Created：建仓成功。
      if (response.status === 201) {
        return;
      }
      // 409 Conflict：仓已存在 → 视为成功（create-or-get 幂等，见文件头注释）。
      if (response.status === 409) {
        return;
      }
      // 其余（401/403/404/422/5xx）→ 抛错。响应体首段入 cause 供排障，绝不外露给前端。
      const detail = await safeReadText(response);
      throw new Error(`Gitea createRepo 失败：status=${response.status} repo=${repoName}`, { cause: detail });
    }
  };
}
