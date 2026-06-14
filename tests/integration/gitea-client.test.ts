/**
 * A.11 GiteaClient 契约自测（mock fetch，不连真 Gitea）：验证 createRepo 把端口方法翻译成正确的 Gitea
 * HTTP 调用，且 409（仓已存在）按幂等成功处理、其余非 2xx/网络失败按错误抛出。
 *
 * 类型安全：不读 vi.fn 的 `.mock.calls`（它退化成 any[]），改用自建强类型数组记录 (input, init)；
 * body 先用 typeof 窄化成 string 再做子串断言，不用 JSON.parse(any) / as。
 */
import { afterEach, describe, expect, it, vi } from "vitest";

import { createGiteaClient } from "@narrative-maestro/core";
import type { GiteaConfig } from "@narrative-maestro/core";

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

// 用带形参的 impl 安装 fetch stub：把 (input, init) 记进强类型数组，再返回调用方给的响应。
function stubFetch(responder: () => Promise<Response>): ReturnType<typeof vi.fn> {
  const fetchMock = vi.fn((input: string | URL | Request, init?: RequestInit) => {
    recordedCalls.push({ input, init });
    return responder();
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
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
    expect(call).toBeDefined();
    // 末尾斜杠已规整，org 入 path，repo 名取路径末段。
    expect(call?.input).toBe("http://127.0.0.1:3001/api/v1/orgs/nm-platform/repos");
    const init = call?.init;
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
