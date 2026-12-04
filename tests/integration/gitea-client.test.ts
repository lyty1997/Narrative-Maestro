/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证Gitea 客户端的 API 或外部适配集成边界。
 */

/**
 * A.11 GiteaClient 契约自测（mock fetch，不连真 Gitea）：验证 createRepo 把端口方法翻译成正确的 Gitea
 * HTTP 调用，且 409（仓已存在）按幂等成功处理、其余非 2xx/网络失败按错误抛出。
 *
 * 类型安全：不读 vi.fn 的 `.mock.calls`（它退化成 any[]），改用自建强类型数组记录 (input, init)；
 * body 先用 typeof 窄化成 string 再做子串断言，不用 JSON.parse(any) / as。
 */
import { createServer } from "node:http";
import type { Server, ServerResponse } from "node:http";

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { createGiteaClient, DomainError, GitContentConflictError, sha256Hex } from "@narrative-maestro/core";
import type { GiteaConfig } from "@narrative-maestro/core";

import { commitAndMeasureChange } from "../../packages/core/src/services/chapter-service-support.ts";

// baseUrl 故意带末尾斜杠，验证内部规整不会拼出 //api。
const config: GiteaConfig = {
  baseUrl: "http://127.0.0.1:3001/",
  token: "test-token-secret",
  org: "nm-platform"
};

// 强类型记录每次 fetch 调用的入参，afterEach 清空。
interface RecordedCall {
  readonly input: string | URL | Request;
  readonly init: RequestInit | undefined;
}
const recordedCalls: RecordedCall[] = [];

// 用带形参的 impl 安装 fetch stub：把 (input, init) 记进强类型数组，再把它们交给 responder 决定响应。
// responder 收 (input, init) 以便按 method（GET vs PUT）分流——commitFile 会先 GET 后 PUT 两次调用。
// 既有零参回调 `() => Promise.resolve(...)` 仍可赋值（少参可赋给多参的函数）。
function stubFetch(
  responder: (input: string | URL | Request, init: RequestInit | undefined) => Promise<Response>
): ReturnType<typeof vi.fn> {
  const fetchMock = vi.fn((input: string | URL | Request, init?: RequestInit) => {
    recordedCalls.push({ input, init });
    return responder(input, init);
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

// 构造 application/json 响应。
function jsonResponse(payload: unknown, status: number): Response {
  return new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json" } });
}

// 把文本编码成 Gitea contents API 返回的 base64 正文（与适配器解码口径一致）。
function b64(text: string): string {
  return Buffer.from(text, "utf8").toString("base64");
}

function abortedSignalError(signal: AbortSignal): Error {
  try {
    signal.throwIfAborted();
  } catch (cause) {
    return cause instanceof Error ? cause : new Error("测试 Gitea signal 已取消", { cause });
  }
  return new Error("测试 Gitea signal 尚未取消");
}

afterEach(() => {
  vi.unstubAllGlobals();
  recordedCalls.length = 0;
});

describe("A.11 GiteaClient.createRepo", () => {
  it("201 → 建仓成功，且 URL/method/headers/body 映射正确", async () => {
    const fetchMock = stubFetch(() => Promise.resolve(new Response("{}", { status: 201 })));
    const client = createGiteaClient(config);

    await expect(client.createRepo({ gitRepoPath: "repos/018f-proj-id" })).resolves.toBeUndefined();
    expect(fetchMock).toHaveBeenCalledOnce();

    const call = recordedCalls[0];
    if (call === undefined) throw new Error("期望记录一次 Gitea createRepo 请求");
    // 末尾斜杠已规整，org 入 path，repo 名取路径末段。
    expect(call.input).toBe("http://127.0.0.1:3001/api/v1/orgs/nm-platform/repos");
    const init = call.init;
    expect(init?.method).toBe("POST");
    expect(new Headers(init?.headers).get("authorization")).toBe("token test-token-secret");
    expect(init?.signal).toBeInstanceOf(AbortSignal);

    const body = init?.body;
    if (typeof body !== "string") {
      throw new Error("期望 body 是 JSON 字符串");
    }
    // JSON.stringify 无空格输出，直接子串断言（避开 JSON.parse 的 any，保持类型安全）。
    expect(body).toContain('"name":"018f-proj-id"');
    expect(body).toContain('"private":true');
    expect(body).toContain('"auto_init":true');
    expect(body).toContain('"default_branch":"main"');
  });

  it("409（仓已存在）→ 按 create-or-get 幂等视为成功，不抛错", async () => {
    stubFetch(() => Promise.resolve(new Response("conflict", { status: 409 })));
    const client = createGiteaClient(config);
    await expect(client.createRepo({ gitRepoPath: "repos/exists" })).resolves.toBeUndefined();
  });

  it("500 → 抛错（→ UoW markFailedRetryable，同 key 可重试）", async () => {
    stubFetch(() => Promise.resolve(new Response("boom", { status: 500 })));
    const client = createGiteaClient(config);
    await expect(client.createRepo({ gitRepoPath: "repos/p1" })).rejects.toThrow(/status=500/);
  });

  it("网络层失败（fetch reject）→ 抛错", async () => {
    stubFetch(() => Promise.reject(new Error("ECONNREFUSED")));
    const client = createGiteaClient(config);
    await expect(client.createRepo({ gitRepoPath: "repos/p2" })).rejects.toThrow(/网络失败/);
  });

  it("非法 git_repo_path（无有效末段）→ 抛错，不发请求", async () => {
    const fetchMock = stubFetch(() => Promise.resolve(new Response("{}", { status: 201 })));
    const client = createGiteaClient(config);
    await expect(client.createRepo({ gitRepoPath: "" })).rejects.toThrow(/非法 git_repo_path/);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("#10 GiteaClient.deleteRepo（孤儿仓回收）", () => {
  it("204 → 删仓成功，且 URL/method/headers 映射正确（DELETE /repos/{org}/{repo}）", async () => {
    const fetchMock = stubFetch(() => Promise.resolve(new Response(null, { status: 204 })));
    const client = createGiteaClient(config);

    await expect(client.deleteRepo({ gitRepoPath: "repos/018f-proj-id" })).resolves.toBeUndefined();
    expect(fetchMock).toHaveBeenCalledOnce();

    const call = recordedCalls[0];
    expect(call?.input).toBe("http://127.0.0.1:3001/api/v1/repos/nm-platform/018f-proj-id");
    expect(call?.init?.method).toBe("DELETE");
    expect(new Headers(call?.init?.headers).get("authorization")).toBe("token test-token-secret");
    expect(call?.init?.signal).toBeInstanceOf(AbortSignal);
  });

  it("404（仓本就不存在）→ 幂等视为已删成功，不抛错", async () => {
    stubFetch(() => Promise.resolve(new Response("not found", { status: 404 })));
    const client = createGiteaClient(config);
    await expect(client.deleteRepo({ gitRepoPath: "repos/gone" })).resolves.toBeUndefined();
  });

  it("500 → 抛错（由 UoW 吞掉经 onBackgroundError 上报，不覆盖原始业务错误）", async () => {
    stubFetch(() => Promise.resolve(new Response("boom", { status: 500 })));
    const client = createGiteaClient(config);
    await expect(client.deleteRepo({ gitRepoPath: "repos/p1" })).rejects.toThrow(/status=500/);
  });

  it("网络层失败（fetch reject）→ 抛错", async () => {
    stubFetch(() => Promise.reject(new Error("ECONNREFUSED")));
    const client = createGiteaClient(config);
    await expect(client.deleteRepo({ gitRepoPath: "repos/p2" })).rejects.toThrow(/网络失败/);
  });
});

describe("A.11-P2 GiteaClient.getFile", () => {
  it("200 → base64 解码 + 返回 blobSha/lastCommitSha；URL/headers 映射正确", async () => {
    const fetchMock = stubFetch(() =>
      Promise.resolve(
        jsonResponse(
          { content: b64("正文ABC"), sha: "blob-1", last_commit_sha: "commit-1", encoding: "base64" },
          200
        )
      )
    );
    const client = createGiteaClient(config);

    const result = await client.getFile("repos/p1", "chapters/v01/ch001.md", "main");
    expect(result).toEqual({ content: "正文ABC", blobSha: "blob-1", lastCommitSha: "commit-1" });
    expect(fetchMock).toHaveBeenCalledOnce();

    const call = recordedCalls[0];
    // 末尾斜杠已规整；org=nm-platform、repo=末段 p1；filePath 原样入 path；ref 走 query。
    expect(call?.input).toBe(
      "http://127.0.0.1:3001/api/v1/repos/nm-platform/p1/contents/chapters/v01/ch001.md?ref=main"
    );
    expect(call?.init?.method).toBe("GET");
    expect(new Headers(call?.init?.headers).get("authorization")).toBe("token test-token-secret");
    expect(call?.init?.signal).toBeInstanceOf(AbortSignal);
  });

  it("404 → null（文件不存在 = 首次发布）", async () => {
    stubFetch(() => Promise.resolve(new Response("not found", { status: 404 })));
    const client = createGiteaClient(config);
    await expect(client.getFile("repos/p1", "chapters/v01/ch001.md", "main")).resolves.toBeNull();
  });

  it("500 → 抛错", async () => {
    stubFetch(() => Promise.resolve(new Response("boom", { status: 500 })));
    const client = createGiteaClient(config);
    await expect(client.getFile("repos/p1", "chapters/v01/ch001.md", "main")).rejects.toThrow(/status=500/);
  });
});

describe("A.11-P2 GiteaClient.commitFile", () => {
  // commitFile 入参基底：各用例覆写 content/contentHash。
  const baseInput = {
    gitRepoPath: "repos/p1",
    filePath: "chapters/v01/ch001.md",
    message: "[author] edit: ch1",
    author: { name: "丹尼斯", email: "user-1@nm.local" }
  } as const;

  it("首发（GET 404）→ POST 不带 sha 创建 → {reused:false}；committer 固定、author 传入、body 无 sha", async () => {
    // Gitea 1.24.6：创建走 POST（无 sha）；PUT 无 sha 会 422「[SHA]: Required」（P6 真 Gitea 暴露，见 client.ts）。
    const fetchMock = stubFetch((_input, init) =>
      init?.method === "POST"
        ? Promise.resolve(jsonResponse({ commit: { sha: "new-commit-1" } }, 201))
        : Promise.resolve(new Response("not found", { status: 404 }))
    );
    const client = createGiteaClient(config);

    const result = await client.commitFile({
      ...baseInput,
      content: "首发正文",
      contentHash: sha256Hex("首发正文")
    });
    expect(result).toEqual({ sha: "new-commit-1", reused: false, previousContentLength: null }); // 首发 HEAD 不存在
    expect(fetchMock).toHaveBeenCalledTimes(2); // 先 GET 后 POST

    const created = recordedCalls[1];
    expect(created?.init?.method).toBe("POST"); // 创建用 POST（非 PUT）
    expect(created?.input).toBe(
      "http://127.0.0.1:3001/api/v1/repos/nm-platform/p1/contents/chapters/v01/ch001.md"
    );
    const body = created?.init?.body;
    if (typeof body !== "string") throw new Error("期望 POST body 是 JSON 字符串");
    expect(body).toContain(`"content":"${b64("首发正文")}"`);
    expect(body).toContain('"message":"[author] edit: ch1"');
    expect(body).toContain('"branch":"main"');
    expect(body).toContain('"author":{"name":"丹尼斯","email":"user-1@nm.local"}');
    // committer 固定平台账号（git-governance §2），调用方无法覆盖。
    expect(body).toContain('"committer":{"name":"narrative-maestro","email":"noreply@nm.local"}');
    expect(body).not.toContain('"sha"'); // 创建不带 blob sha
  });

  it("更新（GET 命中、内容不同）→ PUT 带当前 blob sha（文件级乐观锁）→ {reused:false}", async () => {
    const fetchMock = stubFetch((_input, init) =>
      init?.method === "PUT"
        ? Promise.resolve(jsonResponse({ commit: { sha: "new-commit-2" } }, 200))
        : Promise.resolve(
            jsonResponse({ content: b64("旧正文"), sha: "blob-old", last_commit_sha: "commit-old" }, 200)
          )
    );
    const client = createGiteaClient(config);

    const result = await client.commitFile({
      ...baseInput,
      content: "新正文",
      contentHash: sha256Hex("新正文")
    });
    expect(result).toEqual({ sha: "new-commit-2", reused: false, previousContentLength: "旧正文".length }); // 旧正文长度
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const put = recordedCalls[1];
    const body = put?.init?.body;
    if (typeof body !== "string") throw new Error("期望 PUT body 是 JSON 字符串");
    expect(body).toContain('"sha":"blob-old"');
  });

  it("content_hash 命中（内容未变）→ 复用 lastCommitSha、不发起 PUT → {reused:true}", async () => {
    const fetchMock = stubFetch((_input, init) => {
      if (init?.method === "PUT") throw new Error("命中复用不应发起 PUT");
      return Promise.resolve(
        jsonResponse({ content: b64("同一正文"), sha: "blob-x", last_commit_sha: "commit-reuse" }, 200)
      );
    });
    const client = createGiteaClient(config);

    const result = await client.commitFile({
      ...baseInput,
      content: "同一正文",
      contentHash: sha256Hex("同一正文")
    });
    expect(result).toEqual({ sha: "commit-reuse", reused: true, previousContentLength: "同一正文".length });
    expect(fetchMock).toHaveBeenCalledOnce(); // 只有 GET，无 PUT
  });

  it("Writer expected base 在 content_hash 复用前校验，失配时不提交也不错误复用", async () => {
    const fetchMock = stubFetch((_input, init) => {
      if (init?.method === "PUT" || init?.method === "POST") {
        throw new Error("expected base 失配后不得提交");
      }
      return Promise.resolve(
        jsonResponse({ content: b64("同一正文"), sha: "blob-x", last_commit_sha: "commit-new" }, 200)
      );
    });
    const client = createGiteaClient(config);

    await expect(
      client.commitFile({
        ...baseInput,
        content: "同一正文",
        contentHash: sha256Hex("同一正文"),
        expectedBaseGitRef: "commit-old"
      })
    ).rejects.toMatchObject({
      expectedBaseGitRef: "commit-old",
      actualBaseGitRef: "commit-new"
    });
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("PUT 409（blob 冲突 = 并发改写）→ 抛错（service 据此映射冲突错误码）", async () => {
    let getCalls = 0;
    const fetchMock = stubFetch((_input, init) => {
      if (init?.method === "PUT") return Promise.resolve(new Response("conflict", { status: 409 }));
      getCalls += 1;
      return Promise.resolve(
        getCalls === 1
          ? jsonResponse({ content: b64("旧"), sha: "blob-old", last_commit_sha: "c-old" }, 200)
          : jsonResponse({ content: b64("他人新正文"), sha: "blob-new", last_commit_sha: "c-new" }, 200)
      );
    });
    const client = createGiteaClient(config);
    const error = await client
      .commitFile({ ...baseInput, content: "新", contentHash: sha256Hex("新") })
      .catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(GitContentConflictError);
    expect(error).toMatchObject({ expectedBaseGitRef: "c-old", actualBaseGitRef: "c-new" });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("超时（计时器 abort 取消请求）→ 抛网络失败错误，且不泄露 token", async () => {
    // fetch 永不自行 resolve，只在 signal abort 时 reject——由 fetchWithTimeout 的 setTimeout 触发，真实走超时路径。
    stubFetch(
      (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(new Error("aborted"));
          });
        })
    );
    const client = createGiteaClient({ ...config, timeoutMs: 10 });
    const err: unknown = await client
      .getFile("repos/p1", "chapters/v01/ch001.md", "main")
      .catch((e: unknown) => e);
    if (!(err instanceof Error)) throw new Error("期望抛 Error");
    expect(err.message).toMatch(/网络失败/);
    expect(err.message).not.toContain("test-token-secret"); // token 在 header，不进 URL/message
  });

  it("任务级 AbortSignal 会立即取消在途请求，不等待 Gitea 超时", async () => {
    let markStarted: () => void = () => undefined;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const forwardedSignals: AbortSignal[] = [];
    stubFetch(
      (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          const forwardedSignal = init?.signal;
          if (forwardedSignal === null || forwardedSignal === undefined) {
            reject(new Error("缺少 fetch AbortSignal"));
            return;
          }
          forwardedSignals.push(forwardedSignal);
          forwardedSignal.addEventListener(
            "abort",
            () => {
              reject(abortedSignalError(forwardedSignal));
            },
            { once: true }
          );
          markStarted();
        })
    );
    const controller = new AbortController();
    const client = createGiteaClient({ ...config, timeoutMs: 60_000 });
    const pending = client.getFile("repos/p1", "chapters/v01/ch001.md", "main", {
      executionSignal: controller.signal
    });
    await started;
    controller.abort(new Error("shutdown"));

    await expect(pending).rejects.toThrow(/网络失败/);
    expect(forwardedSignals[0]?.aborted).toBe(true);
  });
});

describe("A.11-P2 GiteaClient 健壮性加固（评审补测）", () => {
  const commitBase = {
    gitRepoPath: "repos/p1",
    filePath: "chapters/v01/ch001.md",
    message: "[author] edit: x",
    author: { name: "丹尼斯", email: "user-1@nm.local" }
  } as const;

  // 真实 Gitea contents API 按 RFC 每 76 字符折行返回 base64。解码必须忽略换行，否则 content_hash 比对错乱（D3 命门）。
  function foldedB64(text: string): string {
    return b64(text).replace(/(.{76})/g, "$1\n");
  }

  it("getFile：折行 base64 解码正确（与无换行口径一致）", async () => {
    const text = "这是一段足够长的章节正文".repeat(20); // 保证 base64 超 76 字符产生折行
    stubFetch(() =>
      Promise.resolve(
        jsonResponse({ content: foldedB64(text), sha: "blob-f", last_commit_sha: "commit-f" }, 200)
      )
    );
    const client = createGiteaClient(config);
    const result = await client.getFile("repos/p1", "chapters/v01/ch001.md", "main");
    expect(result?.content).toBe(text);
  });

  it("commitFile：折行 base64 当前内容 + content_hash 命中 → 复用、不发 PUT", async () => {
    const text = "同一段正文".repeat(30);
    const fetchMock = stubFetch((_input, init) => {
      if (init?.method === "PUT") throw new Error("命中复用不应发起 PUT");
      return Promise.resolve(
        jsonResponse({ content: foldedB64(text), sha: "blob-f", last_commit_sha: "commit-reuse" }, 200)
      );
    });
    const client = createGiteaClient(config);
    const result = await client.commitFile({ ...commitBase, content: text, contentHash: sha256Hex(text) });
    expect(result).toEqual({ sha: "commit-reuse", reused: true, previousContentLength: text.length });
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("getFile：空文件 content:null → 归一成空串（不抛错）", async () => {
    stubFetch(() =>
      Promise.resolve(
        jsonResponse({ content: null, sha: "blob-empty", last_commit_sha: "commit-empty" }, 200)
      )
    );
    const client = createGiteaClient(config);
    const result = await client.getFile("repos/p1", "chapters/v01/ch001.md", "main");
    expect(result).toEqual({ content: "", blobSha: "blob-empty", lastCommitSha: "commit-empty" });
  });

  it("getFile：空文件 content:null 且 size:0 → 仍归一成空串（size===0 不触发超限检测）", async () => {
    // 真 Gitea 对空文件会带 size:0；检测必须只在 size>0 时触发，size:0 是合法空正文。
    stubFetch(() =>
      Promise.resolve(
        jsonResponse({ content: null, sha: "blob-e0", last_commit_sha: "commit-e0", size: 0 }, 200)
      )
    );
    const client = createGiteaClient(config);
    const result = await client.getFile("repos/p1", "chapters/v01/ch001.md", "main");
    expect(result).toEqual({ content: "", blobSha: "blob-e0", lastCommitSha: "commit-e0" });
  });

  it("getFile：超限大文件（content:null 但 size>0）→ 受控错误（不静默当空正文）", async () => {
    // 真 Gitea 1.24.6 对 >10 MiB 文件省略正文：content/encoding=null 但 size=真实字节数（已实测）。
    // 此前会被静默解码成空串 → getVersion/diff 读到空内容、commitFile 误判 content_hash；现升级为受控错误。
    stubFetch(() =>
      Promise.resolve(
        jsonResponse(
          {
            content: null,
            encoding: null,
            sha: "blob-big",
            last_commit_sha: "commit-big",
            size: 11_534_336
          },
          200
        )
      )
    );
    const client = createGiteaClient(config);
    await expect(client.getFile("repos/p1", "chapters/v01/ch001.md", "main")).rejects.toThrow(
      /未返回文件正文/
    );
  });

  it("commitFile：空正文 + 当前也为空（content_hash 命中）→ 复用、不发 PUT", async () => {
    const fetchMock = stubFetch((_input, init) => {
      if (init?.method === "PUT") throw new Error("命中复用不应发起 PUT");
      return Promise.resolve(jsonResponse({ content: "", sha: "blob-e", last_commit_sha: "commit-e" }, 200));
    });
    const client = createGiteaClient(config);
    const result = await client.commitFile({ ...commitBase, content: "", contentHash: sha256Hex("") });
    expect(result).toEqual({ sha: "commit-e", reused: true, previousContentLength: 0 }); // 当前也为空
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("commitFile：空正文首发（GET 404）→ POST 创建、body content 为空串、不带 sha", async () => {
    const fetchMock = stubFetch((_input, init) =>
      init?.method === "POST"
        ? Promise.resolve(jsonResponse({ commit: { sha: "new-empty" } }, 201))
        : Promise.resolve(new Response("not found", { status: 404 }))
    );
    const client = createGiteaClient(config);
    const result = await client.commitFile({ ...commitBase, content: "", contentHash: sha256Hex("") });
    expect(result).toEqual({ sha: "new-empty", reused: false, previousContentLength: null }); // 空正文首发，HEAD 不存在
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const created = recordedCalls[1];
    const body = created?.init?.body;
    if (typeof body !== "string") throw new Error("期望 POST body 是 JSON 字符串");
    expect(body).toContain('"content":""');
    expect(body).not.toContain('"sha"');
  });

  it("commitFile：contentHash 与 content 不自洽（口径漂移）→ 提交前直接抛错，不发任何请求", async () => {
    const fetchMock = stubFetch(() => Promise.resolve(jsonResponse({ commit: { sha: "x" } }, 200)));
    const client = createGiteaClient(config);
    await expect(
      client.commitFile({ ...commitBase, content: "真正内容", contentHash: sha256Hex("不同内容") })
    ).rejects.toThrow(/不自洽/);
    expect(fetchMock).not.toHaveBeenCalled(); // 守护在发请求之前
  });

  it("getFile：200 但 body 漏 last_commit_sha → 受控错误（可被 service 映射），而非裸 ZodError", async () => {
    stubFetch(() => Promise.resolve(jsonResponse({ content: b64("x"), sha: "blob-1" }, 200)));
    const client = createGiteaClient(config);
    await expect(client.getFile("repos/p1", "chapters/v01/ch001.md", "main")).rejects.toThrow(/响应不符预期/);
  });

  it("commitFile：创建响应（POST）漏 commit.sha → 受控错误", async () => {
    stubFetch((_input, init) =>
      init?.method === "POST"
        ? Promise.resolve(jsonResponse({ wrong: "shape" }, 201))
        : Promise.resolve(new Response("not found", { status: 404 }))
    );
    const client = createGiteaClient(config);
    await expect(
      client.commitFile({ ...commitBase, content: "新", contentHash: sha256Hex("新") })
    ).rejects.toThrow(/响应不符预期/);
  });

  it("getFile：403（无效 token/无权限）→ 抛错且不泄露 token", async () => {
    stubFetch(() => Promise.resolve(new Response("forbidden", { status: 403 })));
    const client = createGiteaClient(config);
    const err: unknown = await client
      .getFile("repos/p1", "chapters/v01/ch001.md", "main")
      .catch((e: unknown) => e);
    if (!(err instanceof Error)) throw new Error("期望抛 Error");
    expect(err.message).toMatch(/status=403/);
    expect(err.message).not.toContain("test-token-secret");
  });

  it("commitFile：PUT 阶段超时（GET 正常、PUT abort）→ 抛网络失败", async () => {
    const fetchMock = stubFetch((_input, init) => {
      if (init?.method === "PUT") {
        return new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => {
            reject(new Error("aborted"));
          });
        });
      }
      return Promise.resolve(
        jsonResponse({ content: b64("旧"), sha: "blob-old", last_commit_sha: "c-old" }, 200)
      );
    });
    const client = createGiteaClient({ ...config, timeoutMs: 10 });
    await expect(
      client.commitFile({ ...commitBase, content: "新", contentHash: sha256Hex("新") })
    ).rejects.toThrow(/网络失败/);
    expect(fetchMock).toHaveBeenCalledTimes(2); // GET 成功 + PUT 超时
  });
});

describe("#87 GiteaClient.listCommits 逻辑分页", () => {
  it("服务端单页夹到 50 时，limit=60 固定页宽翻页并返回前 60 条", async () => {
    const serverCommits = Array.from({ length: 65 }, (_, index) => ({
      sha: `sha-${String(index + 1).padStart(2, "0")}`,
      commit: { message: `message-${String(index + 1)}\n` }
    }));
    stubFetch((input) => {
      const url = new URL(input instanceof Request ? input.url : input.toString());
      const requestedLimit = Number(url.searchParams.get("limit"));
      const page = Number(url.searchParams.get("page") ?? "1");
      const effectiveLimit = Math.min(requestedLimit, 50); // 镜像 Gitea MAX_RESPONSE_ITEMS=50。
      const offset = (page - 1) * effectiveLimit;
      return Promise.resolve(jsonResponse(serverCommits.slice(offset, offset + effectiveLimit), 200));
    });
    const client = createGiteaClient(config);

    const commits = await client.listCommits("repos/p1", "chapters/v01/ch001.md", {
      ref: "sha-01",
      limit: 60
    });

    expect(commits).toHaveLength(60);
    expect(commits.map((commit) => commit.sha)).toEqual(
      serverCommits.slice(0, 60).map((commit) => commit.sha)
    );
    expect(commits[0]?.message).toBe("message-1"); // 仍在适配器边界 trimEnd。
    expect(recordedCalls).toHaveLength(2);
    const urls = recordedCalls.map(
      (call) => new URL(call.input instanceof Request ? call.input.url : call.input.toString())
    );
    expect(urls.map((url) => url.searchParams.get("limit"))).toEqual(["50", "50"]);
    expect(urls.map((url) => url.searchParams.get("page"))).toEqual(["1", "2"]);
  });
});

describe("#69 GiteaClient 响应体端到端超时", () => {
  const timeoutMs = 150;
  const watchdogMs = 1_500;
  const reachedStalls = new Set<string>();
  const stalledResponses = new Set<ServerResponse>();
  let server: Server | undefined;
  let baseUrl = "";

  function stallJson(response: ServerResponse, status: number, marker: string): void {
    reachedStalls.add(marker);
    stalledResponses.add(response);
    response.once("close", () => {
      stalledResponses.delete(response);
    });
    // 明确先把 headers + 一段不完整 JSON 发给客户端，再永久停住 body；这与「不发响应头」是不同故障面。
    response.writeHead(status, { "content-type": "application/json" });
    response.flushHeaders();
    response.write('{"partial":');
  }

  beforeAll(async () => {
    server = createServer((request, response) => {
      request.resume(); // 消费客户端请求体，避免测试 server 自己留下背压或 socket 资源。
      response.on("error", () => undefined); // 客户端按期 abort 会关闭 socket；server 端该错误是预期收尾。
      const method = request.method ?? "GET";
      const url = request.url ?? "";

      if (method === "POST" && url === "/api/v1/orgs/nm-platform/repos") {
        stallJson(response, 500, "createRepo");
        return;
      }
      if (method === "DELETE" && url === "/api/v1/repos/nm-platform/delete-stall") {
        stallJson(response, 500, "deleteRepo");
        return;
      }
      if (method === "GET" && url.startsWith("/api/v1/repos/nm-platform/get-stall/contents/")) {
        stallJson(response, 200, "getFile");
        return;
      }
      if (url.startsWith("/api/v1/repos/nm-platform/commit-stall/contents/")) {
        if (method === "GET") {
          response.writeHead(404, { "content-type": "text/plain" });
          response.end("not found");
          return;
        }
        if (method === "POST") {
          stallJson(response, 201, "commitFile");
          return;
        }
      }
      if (method === "GET" && url.startsWith("/api/v1/repos/nm-platform/list-stall/commits?")) {
        stallJson(response, 200, "listCommits");
        return;
      }

      response.writeHead(404, { "content-type": "text/plain" });
      response.end("unexpected test route");
    });

    await new Promise<void>((resolve, reject) => {
      const current = server;
      if (current === undefined) {
        reject(new Error("stub server 未创建"));
        return;
      }
      const onError = (error: Error): void => {
        current.off("listening", onListening);
        reject(error);
      };
      const onListening = (): void => {
        current.off("error", onError);
        resolve();
      };
      current.once("error", onError);
      current.once("listening", onListening);
      current.listen(0, "127.0.0.1");
    });

    const address = server.address();
    if (address === null || typeof address === "string") {
      throw new Error("stub server 未取得 TCP 监听地址");
    }
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  afterEach(() => {
    reachedStalls.clear();
  });

  afterAll(async () => {
    const current = server;
    if (current === undefined) return;
    if (!current.listening) return; // beforeAll 的 listen 若失败，无 server 生命周期可关闭。
    const closed = new Promise<void>((resolve, reject) => {
      current.close((error) => {
        if (error !== undefined) {
          reject(error);
          return;
        }
        resolve();
      });
    });
    // 回归失败时 watchdog 可能先结束断言；显式销毁仍悬挂的响应与连接，保证测试无残留资源。
    for (const response of stalledResponses) response.destroy();
    current.closeAllConnections();
    await closed;
  });

  function client() {
    return createGiteaClient({ baseUrl, token: "stall-test-token", org: "nm-platform", timeoutMs });
  }

  async function expectTimedBodyFailure(
    marker: string,
    operation: () => Promise<unknown>
  ): Promise<{ readonly error: Error; readonly elapsedMs: number }> {
    type Outcome =
      | { readonly kind: "resolved" }
      | { readonly kind: "rejected"; readonly error: unknown }
      | { readonly kind: "watchdog" };

    const startedAt = performance.now();
    let watchdog: ReturnType<typeof setTimeout> | undefined;
    const operationOutcome: Promise<Outcome> = operation().then(
      (): Outcome => ({ kind: "resolved" }),
      (error: unknown): Outcome => ({ kind: "rejected", error })
    );
    const outcome = await Promise.race<Outcome>([
      operationOutcome,
      new Promise<Outcome>((resolve) => {
        watchdog = setTimeout(() => {
          resolve({ kind: "watchdog" });
        }, watchdogMs);
      })
    ]);
    if (watchdog !== undefined) clearTimeout(watchdog);
    const elapsedMs = performance.now() - startedAt;

    expect(reachedStalls.has(marker)).toBe(true); // server 确实已发 headers/部分 body，不是 connect/header 超时。
    expect(outcome.kind).toBe("rejected");
    expect(elapsedMs).toBeGreaterThanOrEqual(timeoutMs * 0.7);
    expect(elapsedMs).toBeLessThan(watchdogMs);
    if (outcome.kind !== "rejected" || !(outcome.error instanceof Error)) {
      throw new Error(`${marker} 应在响应体阶段按 GITEA_TIMEOUT_MS 抛 Error`);
    }
    return { error: outcome.error, elapsedMs };
  }

  it("createRepo：500 headers 后 error body 停滞 → safeReadText 受同一超时约束", async () => {
    const result = await expectTimedBodyFailure("createRepo", () =>
      client().createRepo({ gitRepoPath: "repos/create-stall" })
    );
    expect(result.error.message).toMatch(/status=500/);
  });

  it("deleteRepo：500 headers 后 error body 停滞 → safeReadText 受同一超时约束", async () => {
    const result = await expectTimedBodyFailure("deleteRepo", () =>
      client().deleteRepo({ gitRepoPath: "repos/delete-stall" })
    );
    expect(result.error.message).toMatch(/status=500/);
  });

  it("getFile：200 headers 后 JSON body 停滞 → 约 timeoutMs 抛 AbortError", async () => {
    const result = await expectTimedBodyFailure("getFile", () =>
      client().getFile("repos/get-stall", "chapters/v01/ch001.md", "main")
    );
    expect(result.error.name).toBe("AbortError");
  });

  it("commitFile：201 headers 后 JSON body 停滞 → 仍归类 retryable gitea.unavailable", async () => {
    const content = "新正文";
    const result = await expectTimedBodyFailure("commitFile", () =>
      commitAndMeasureChange(client(), {
        chapter: { id: "018f0000-0000-7000-8000-000000000001", status: "USER_REVIEW", gitRef: null },
        gitRepoPath: "repos/commit-stall",
        filePath: "chapters/v01/ch001.md",
        content,
        contentHash: sha256Hex(content),
        message: "[author] edit: timeout regression",
        author: { name: "测试作者", email: "test-user@nm.local" },
        failureMessage: "Gitea 提交 / 读取失败"
      })
    );
    expect(result.error).toBeInstanceOf(DomainError);
    if (!(result.error instanceof DomainError)) throw new Error("期望 service 边界抛 DomainError");
    expect(result.error.code).toBe("gitea.unavailable");
    expect(result.error.idempotencyFinal).toBe(false);
    expect(result.error.cause).toBeInstanceOf(Error);
  });

  it("listCommits：200 headers 后 JSON body 停滞 → 约 timeoutMs 抛 AbortError", async () => {
    const result = await expectTimedBodyFailure("listCommits", () =>
      client().listCommits("repos/list-stall", "chapters/v01/ch001.md", { ref: "main", limit: 20 })
    );
    expect(result.error.name).toBe("AbortError");
  });
});
