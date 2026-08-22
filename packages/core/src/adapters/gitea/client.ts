/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：实现受控 Gitea HTTP 客户端与内容提交语义。
 */

/**
 * GiteaClient：把 GitRepoProvisioner（建仓，A.11-P0）+ GitContentStore（读/幂等提交单文件，A.11-P2）两个窄端口
 * 翻译成 Gitea HTTP API 调用，让 Project/Chapter service 不直接耦合 Gitea（类比 C 里 `.c` 实现多个 `.h` 接口）。
 *
 * 命名映射（git-governance §1，决策 Option A）：内部路径 `git_repo_path = repos/{project_uuid}` →
 * owner = 配置的 org（nm-platform）、repo 名 = 路径末段（project_uuid，全局唯一 UUIDv7）。
 *
 * 幂等：
 *   - createRepo（端口契约 §8.1）：create-or-get——409「仓已存在」视为成功（同 key 重试 reclaim 会重入 tx2 再次建仓）。
 *   - commitFile（chapter-publish-spec §4.1 D3）：content_hash 幂等——提交前读当前文件正文算 sha256 与传入 contentHash
 *     比对，相等即复用既有 commit、不发起 PUT（崩溃/重试不产生重复 commit）。
 *
 * Gitea 1.24.6 端点（运行实例 swagger + P6 真 e2e 校准）：
 *   GET  /api/v1/repos/{owner}/{repo}/contents/{filepath}?ref={ref}  → { content(base64), sha(blob), last_commit_sha }
 *   POST /api/v1/repos/{owner}/{repo}/contents/{filepath}            → { commit: { sha } }（**创建**新文件，不带 sha）
 *   PUT  /api/v1/repos/{owner}/{repo}/contents/{filepath}            → { commit: { sha } }（**更新**已存在文件，必带 blob sha）
 * 注：PUT 无 sha 会 422「[SHA]: Required」——创建必须 POST、更新才用 PUT（P6 e2e 暴露 P2 设计稿误用 PUT 兼建/改）。
 * token 走 `Authorization: token <token>`（非 Bearer），绝不入日志 / 响应体 / URL。
 */
import { z } from "zod";

import { GitContentConflictError } from "../../services/git-content-store.ts";
import { sha256Hex } from "../../services/content-hash.ts";
import type {
  CommitFileInput,
  CommitFileResult,
  GetFileResult,
  GitContentStore,
  GitRequestOptions
} from "../../services/git-content-store.ts";
import type { GitCommitMeta, GitCommitQuery, GitHistoryReader } from "../../services/git-history-reader.ts";
import type {
  CreateRepoInput,
  DeleteRepoInput,
  GitRepoProvisioner
} from "../../services/git-repo-provisioner.ts";

export interface GiteaConfig {
  readonly baseUrl: string; // 形如 http://127.0.0.1:3001（含末尾斜杠也可，内部会规整）
  readonly token: string; // 平台 admin 个人访问令牌；绝不入日志/响应体
  readonly org: string; // 承载仓库的 org（owner）
  readonly timeoutMs?: number; // 单次请求超时；缺省 10s
}

const DEFAULT_TIMEOUT_MS = 10_000;
// Gitea 1.24.6 默认 MAX_RESPONSE_ITEMS=50；commit 历史端口的 limit 是逻辑上限，超过单页时由适配器分页兑现。
const GITEA_COMMITS_PAGE_SIZE = 50;

// commit committer 固定为平台账号（git-governance §2）；埋在适配器内，调用方只传 author（用户）。
const COMMITTER = { name: "narrative-maestro", email: "noreply@nm.local" } as const;

// 只挑本适配器消费的字段；zod 默认剥离未知键，故 Gitea 多返的字段被忽略，不破坏类型安全。
const GiteaContentsSchema = z.object({
  // content 为 null 有两种成因，必须靠 size 区分（见 getFile 解码逻辑）：
  //   ① 空文件（0 字节）——部分 Gitea 版本/路径回 null/空串，size=0，是合法空正文；
  //   ② 文件超过 contents API blob 上限——Gitea 省略正文，content/encoding 回 null 但 size=真实字节数。
  //      已对运行实例 1.24.6 实测：≤8 MiB 正常返 content，>10 MiB（默认 DEFAULT_MAX_BLOB_SIZE）即 content=null。
  // 故放宽为 nullable，解码时按 size 分流：size>0 却无正文 → 受控错误（不可静默当空正文）。
  content: z.string().nullable(), // base64 编码的文件正文（空文件 / 超限文件可能为 null）
  sha: z.string(), // blob sha（PUT 更新的乐观锁）
  last_commit_sha: z.string(), // 最后改动本文件的 commit sha
  // 文件真实字节数（Gitea 对文件恒返回，与是否省略 content 无关）——用于区分「空文件」与「超限省略正文」。
  // 设为 optional 而非 required：真 Gitea 恒带 size，但若某响应缺省 size，宁可退回旧行为（按空串处理）也不要
  // 因缺一个字段把所有文件读取打成解析失败 503——optional 让缺省 size 时检测不触发、不影响正常文件。
  size: z.number().int().nonnegative().optional()
});
const GiteaCommitResponseSchema = z.object({
  commit: z.object({ sha: z.string() }) // 新产生的 commit sha
});
// commits 列表（GET /commits）：每项 { sha, commit:{ message } }；只挑 listVersions/getVersion 需要的两字段。
const GiteaCommitListSchema = z.array(
  z.object({
    sha: z.string(),
    commit: z.object({ message: z.string() })
  })
);

/**
 * 校验 Gitea 响应形态：safeParse 失败 → 抛**受控**错误（而非裸 ZodError 冒泡）。
 * 这样「200 但 body 不符预期（如漏返 last_commit_sha）」与「PUT 200 漏返 commit.sha」会变成一个可被 service 层
 * 统一映射（gitea.unavailable）的明确错误，而不是钻过错误映射的未分类异常。cause 是 ZodError，无 token。
 */
function parseGitea<T>(schema: z.ZodType<T>, raw: unknown, context: string): T {
  const result = schema.safeParse(raw);
  if (!result.success) {
    throw new Error(`Gitea 响应不符预期（${context}）`, { cause: result.error });
  }
  return result.data;
}

// 不读 body 的早返回路径（201/409/404）主动丢弃响应体，让 undici 及时归还连接（资源安全：句柄生命周期）。
// 取消失败无害（body 可能已被消费 / 无 body），用 .catch 吞掉以避免空 catch 块。
async function discardBody(response: Response): Promise<void> {
  await response.body?.cancel().catch(() => undefined);
}

// 从 git_repo_path 取末段作为 Gitea repo 名。`repos/{projectId}` → `{projectId}`。
function extractRepoName(gitRepoPath: string): string {
  const segments = gitRepoPath.split("/").filter((segment) => segment.length > 0);
  const last = segments.at(-1); // noUncheckedIndexedAccess：at(-1) 返回 string | undefined
  if (last === undefined) {
    throw new Error(`非法 git_repo_path（无有效末段）：${gitRepoPath}`);
  }
  return last;
}

// contents API 的 URL：filepath 按段编码（保留 `/` 作分隔，段内特殊字符转义）。
function buildContentsUrl(base: string, org: string, repo: string, filePath: string): string {
  const encodedPath = filePath
    .split("/")
    .filter((segment) => segment.length > 0)
    .map((segment) => encodeURIComponent(segment))
    .join("/");
  return `${base}/api/v1/repos/${encodeURIComponent(org)}/${encodeURIComponent(repo)}/contents/${encodedPath}`;
}

// base64 编解码：Gitea contents API 以 base64 收发正文。Buffer 解码时忽略空白/换行，故对 Gitea 的折行 base64 安全。
function encodeBase64(text: string): string {
  return Buffer.from(text, "utf8").toString("base64");
}
function decodeBase64(b64: string): string {
  return Buffer.from(b64, "base64").toString("utf8");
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

/**
 * 带超时的完整 HTTP 请求：AbortController 覆盖 fetch（连接 + 响应头）和 handleResponse（响应体消费）。
 * fetch 在响应头到达时就 resolve，故 timer 必须等 handleResponse 完成后再清理；否则 GITEA_TIMEOUT_MS 会在
 * response.json()/text() 前失效，body stall 退化成 undici 默认约 300s 超时（#69）。
 * 网络层失败（连接拒绝 / DNS / fetch 阶段 abort）统一抛错；body 阶段 AbortError 原样交给既有 service 边界
 * 映射为 gitea.unavailable，保持 publish/revert 的 retryable 幂等语义。
 */
async function fetchWithTimeout<T>(
  url: string,
  init: Readonly<RequestInit>,
  timeoutMs: number,
  handleResponse: (response: Response) => Promise<T>,
  executionSignal?: AbortSignal
): Promise<T> {
  const controller = new AbortController();
  const forwardAbort = (): void => {
    controller.abort(executionSignal?.reason);
  };
  if (executionSignal?.aborted === true) forwardAbort();
  else executionSignal?.addEventListener("abort", forwardAbort, { once: true });
  const timer = setTimeout(() => {
    controller.abort();
  }, timeoutMs);
  try {
    let response: Response;
    try {
      response = await fetch(url, { ...init, signal: controller.signal });
    } catch (err) {
      throw new Error(`Gitea 请求网络失败：${url}`, { cause: err });
    }
    return await handleResponse(response);
  } finally {
    // 响应体正常消费、读取失败或 abort 后都清理定时器（资源安全：setTimeout 必须在作用域结束时清理）。
    clearTimeout(timer);
    executionSignal?.removeEventListener("abort", forwardAbort);
  }
}

export function createGiteaClient(
  config: Readonly<GiteaConfig>
): GitRepoProvisioner & GitContentStore & GitHistoryReader {
  const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  // 规整 baseUrl：去掉末尾斜杠，避免拼出 `//api/...`。
  const base = config.baseUrl.replace(/\/+$/, "");

  // 统一鉴权 + JSON 头。Gitea 个人访问令牌走 `Authorization: token <token>`（非 Bearer）。
  const authJsonHeaders = (): Record<string, string> => ({
    authorization: `token ${config.token}`,
    "content-type": "application/json",
    accept: "application/json"
  });

  const createRepo = async (input: Readonly<CreateRepoInput>): Promise<void> => {
    const repoName = extractRepoName(input.gitRepoPath);
    const url = `${base}/api/v1/orgs/${encodeURIComponent(config.org)}/repos`;
    await fetchWithTimeout(
      url,
      {
        method: "POST",
        headers: authJsonHeaders(),
        body: JSON.stringify({
          name: repoName,
          private: true,
          auto_init: true, // 初始化 README.md + 默认分支（git-governance §1）
          default_branch: "main"
        })
      },
      timeoutMs,
      async (response) => {
        if (response.status === 201 || response.status === 409) {
          // 201=建仓成功；409=仓已存在 → create-or-get 幂等成功（见文件头）。两者都不读 body，主动丢弃释放连接。
          await discardBody(response);
          return;
        }
        const detail = await safeReadText(response);
        throw new Error(`Gitea createRepo 失败：status=${response.status} repo=${repoName}`, {
          cause: detail
        });
      }
    );
  };

  // 删孤儿仓（#10）：DELETE /repos/{owner}/{repo}。仅由 UoW 在 createProject 的 final 失败时 best-effort 调用。
  // 幂等：204=删成功 / 404=仓本就不存在（已达「已删」目标）→ 都视为成功。其余 status 抛错，由 UoW 吞掉经 onBackgroundError 上报。
  const deleteRepo = async (input: Readonly<DeleteRepoInput>): Promise<void> => {
    const repoName = extractRepoName(input.gitRepoPath);
    const url = `${base}/api/v1/repos/${encodeURIComponent(config.org)}/${encodeURIComponent(repoName)}`;
    await fetchWithTimeout(
      url,
      { method: "DELETE", headers: authJsonHeaders() },
      timeoutMs,
      async (response) => {
        if (response.status === 204 || response.status === 404) {
          await discardBody(response);
          return;
        }
        const detail = await safeReadText(response);
        throw new Error(`Gitea deleteRepo 失败：status=${response.status} repo=${repoName}`, {
          cause: detail
        });
      }
    );
  };

  const getFile = async (
    gitRepoPath: string,
    filePath: string,
    ref: string,
    options?: Readonly<GitRequestOptions>
  ): Promise<GetFileResult | null> => {
    const repoName = extractRepoName(gitRepoPath);
    const url = `${buildContentsUrl(base, config.org, repoName, filePath)}?ref=${encodeURIComponent(ref)}`;
    return fetchWithTimeout(
      url,
      { method: "GET", headers: authJsonHeaders() },
      timeoutMs,
      async (response) => {
        if (response.status === 404) {
          // 文件（或仓）不存在 → 视为首次发布（§4.1 review #5）。不读 body，主动丢弃释放连接。
          // 注：404 无法区分「仓不存在」与「文件不存在」；M1 仓必随项目建好，故按首发处理，仓真缺失会在后续 PUT 自爆为错误。
          await discardBody(response);
          return null;
        }
        if (!response.ok) {
          const detail = await safeReadText(response);
          throw new Error(`Gitea getFile 失败：status=${response.status} repo=${repoName} path=${filePath}`, {
            cause: detail
          });
        }
        const raw: unknown = await response.json(); // json() 回 any → 先收成 unknown，再 zod 收窄（不用 as）
        const parsed = parseGitea(GiteaContentsSchema, raw, `getFile contents ${repoName}/${filePath}`);
        const content = decodeBase64(parsed.content ?? ""); // 空文件 / 超限文件 content 可能为 null → 先归一
        // 解码后正文为空、但 size 表明文件非空 → Gitea 省略了正文（超 contents API blob 上限，默认 10 MiB）。
        // 绝不能静默当「空正文」返回：否则 getVersion/diff 会把超限大章节读成空内容（静默数据丢失），
        // commitFile 会用 sha256("") 误判 content_hash（漏提交真实改动 / 错误复用）。升级为受控错误（callGitea
        // / publish 钩子映射成 gitea.unavailable），让调用方显式失败而非拿到错误的空正文。
        // 真·空文件（size===0 或 size 缺省）与空串自洽，不触发，仍走正常空正文路径。
        if (content.length === 0 && (parsed.size ?? 0) > 0) {
          throw new Error(
            `Gitea 未返回文件正文（疑似超出 contents API 体积上限）：repo=${repoName} path=${filePath} size=${String(parsed.size)}`
          );
        }
        return {
          content,
          blobSha: parsed.sha,
          lastCommitSha: parsed.last_commit_sha
        };
      },
      options?.executionSignal
    );
  };

  const commitFile = async (
    input: Readonly<CommitFileInput>,
    options?: Readonly<GitRequestOptions>
  ): Promise<CommitFileResult> => {
    const repoName = extractRepoName(input.gitRepoPath);
    const branch = input.branch ?? "main";
    // 自洽守护：contentHash 必须 == sha256(content)。两者由调用方各自计算（content-hash.ts 要求字节级一致），
    // 一旦漂移会静默破坏幂等（误判命中→漏提交真实改动；或永不命中→重复 commit）。在此把「口径漂移」从
    // 静默错误升级为提交即炸的硬错误（系统边界运行时校验，代价是多算一次 sha256，正文级可忽略）。
    if (sha256Hex(input.content) !== input.contentHash) {
      throw new Error(
        `commitFile：contentHash 与 content 不自洽（调用方哈希口径漂移）path=${input.filePath}`
      );
    }
    // 提交前读当前文件，判 content_hash 是否命中（§4.1 D3 幂等）。
    const current = await getFile(input.gitRepoPath, input.filePath, branch, options);
    if (
      input.expectedBaseGitRef !== undefined &&
      (current?.lastCommitSha ?? null) !== input.expectedBaseGitRef
    ) {
      throw new GitContentConflictError(input.expectedBaseGitRef, current?.lastCommitSha ?? null);
    }
    if (current !== null && sha256Hex(current.content) === input.contentHash) {
      // 内容未变 → 复用本文件 last_commit_sha，不发起 PUT、不产生重复 commit。
      // previousContentLength = 当前正文长度（reused 下 == 新正文长度，调用方会据此弃为 null，见端口注释）。
      return { sha: current.lastCommitSha, reused: true, previousContentLength: current.content.length };
    }
    const url = buildContentsUrl(base, config.org, repoName, input.filePath);
    const body = {
      content: encodeBase64(input.content),
      message: input.message,
      branch,
      author: { name: input.author.name, email: input.author.email },
      committer: COMMITTER,
      // 更新已存在文件必须带当前 blob sha（文件级乐观锁，Gitea 校验不符即 409/422）；创建不带 sha。
      ...(current !== null ? { sha: current.blobSha } : {})
    };
    // Gitea 1.24.6：**创建用 POST、更新用 PUT**。PUT 无 sha 会 422「[SHA]: Required」——
    // PUT 语义是「改已存在文件，必带 blob sha」，建文件必须走 POST（A.11-P6 真 Gitea e2e 暴露：
    // P2 设计稿误以为 PUT 可兼建/改）。两者均返 { commit: { sha } }（201/200 都 .ok）。
    const method = current === null ? "POST" : "PUT";
    return fetchWithTimeout(
      url,
      { method, headers: authJsonHeaders(), body: JSON.stringify(body) },
      timeoutMs,
      async (response) => {
        if (!response.ok) {
          // 含 409/422（blob 冲突=并发改写）与 5xx——一律抛错，由 service 映射 gitea.unavailable / 冲突错误码。
          const detail = await safeReadText(response);
          if (response.status === 409 || response.status === 422) {
            // 初始 current 只是 GET→write 窗口之前的快照；冲突本身证明它已经不再可信。
            // 再读一次章节文件，把真正参与冲突处理的最新 file ref 交给上层；重读失败则保持依赖失败，
            // 不能用旧 SHA 伪造一个 expected===actual 的 409。
            const refreshed = await getFile(input.gitRepoPath, input.filePath, branch, options);
            throw new GitContentConflictError(
              input.expectedBaseGitRef ?? current?.lastCommitSha ?? null,
              refreshed?.lastCommitSha ?? null,
              detail
            );
          }
          throw new Error(
            `Gitea commitFile 失败：status=${response.status} repo=${repoName} path=${input.filePath}`,
            {
              cause: detail
            }
          );
        }
        const raw: unknown = await response.json();
        // context 标签随实际动词（POST 创建 / PUT 更新）：畸形响应排障时不把 POST 误标 PUT（P6 review P6-2）。
        const parsed = parseGitea(
          GiteaCommitResponseSchema,
          raw,
          `commitFile ${method} ${repoName}/${input.filePath}`
        );
        // previousContentLength：更新时 = 旧正文长度（current 非空）；首发时 current===null → null（HEAD 不存在）。
        return {
          sha: parsed.commit.sha,
          reused: false,
          previousContentLength: current === null ? null : current.content.length
        };
      },
      options?.executionSignal
    );
  };

  const listCommits = async (
    gitRepoPath: string,
    filePath: string,
    query: Readonly<GitCommitQuery>,
    options?: Readonly<GitRequestOptions>
  ): Promise<readonly GitCommitMeta[]> => {
    const repoName = extractRepoName(gitRepoPath);
    if (!Number.isSafeInteger(query.limit) || query.limit <= 0) {
      throw new Error(`Gitea listCommits 非法逻辑 limit：${String(query.limit)}`);
    }

    // page 的 offset 由同一请求的 limit 决定，故所有页必须保持固定 pageSize：请求 60 时用 50+50 后裁到 60，
    // 不能第二页改成 limit=10,page=2（那会从 offset=10 起读，与第一页重叠）。ref 固定为本页最新已登记 SHA，
    // 因此分页期间即使仓库 HEAD 前进，历史锚点也不漂移。
    const pageSize = Math.min(query.limit, GITEA_COMMITS_PAGE_SIZE);
    const commits: GitCommitMeta[] = [];
    for (let page = 1; commits.length < query.limit; page += 1) {
      // URLSearchParams 构造 query（编码规范：URL 用 URLSearchParams，不手拼）。
      const params = new URLSearchParams({
        sha: query.ref,
        path: filePath,
        limit: String(pageSize),
        page: String(page)
      });
      const url = `${base}/api/v1/repos/${encodeURIComponent(config.org)}/${encodeURIComponent(repoName)}/commits?${params.toString()}`;
      const pageCommits = await fetchWithTimeout(
        url,
        { method: "GET", headers: authJsonHeaders() },
        timeoutMs,
        async (response): Promise<readonly GitCommitMeta[]> => {
          if (response.status === 404) {
            // 仓/文件/ref 不存在 → 端口契约返回空数组（service 据 PG 行是否存在决定 not_found 语义）。不读 body，主动丢弃。
            await discardBody(response);
            return [];
          }
          if (!response.ok) {
            const detail = await safeReadText(response);
            throw new Error(
              `Gitea listCommits 失败：status=${response.status} repo=${repoName} path=${filePath} page=${String(page)}`,
              {
                cause: detail
              }
            );
          }
          const raw: unknown = await response.json();
          const parsed = parseGitea(
            GiteaCommitListSchema,
            raw,
            `listCommits ${repoName}/${filePath} page=${String(page)}`
          );
          // 只外露 {sha, message}：commit.message 是 git 权威文案（D5），与 PG 版本行的 source/author 互补。
          // trimEnd：git 存储会在 commit message 末尾追加换行，Gitea API 原样返回（如 "edit: v1\n"）——在适配器边界归一化
          // 去掉尾部空白/换行，使返回 message 与提交时一致（round-trip），不把 git 存储 artifact 泄漏到 wire/前端（P6 真 Gitea 暴露）。
          return parsed.map((item) => ({ sha: item.sha, message: item.commit.message.trimEnd() }));
        },
        options?.executionSignal
      );
      commits.push(...pageCommits);
      if (pageCommits.length < pageSize) break;
    }
    return commits.slice(0, query.limit);
  };

  return { createRepo, deleteRepo, getFile, commitFile, listCommits };
}
