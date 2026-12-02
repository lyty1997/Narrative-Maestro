// @vitest-environment jsdom

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证 session QueryClient 轮换会 remount observer 子树，并把迟到 mutation 限制在退休 client。
 */

import { MutationObserver } from "@tanstack/query-core";
import { useQuery } from "@tanstack/react-query";
import { act, render, screen } from "@testing-library/react";
import { createElement, useEffect, type ReactElement } from "react";
import { describe, expect, it, vi } from "vitest";

import { SessionQueryClientProvider } from "../../apps/web/app/providers.tsx";
import { qk } from "../../apps/web/src/api/query-keys.ts";
import { createAppQueryClient } from "../../apps/web/src/api/query-policy.ts";
import {
  SessionQueryClientContractError,
  createSessionQueryClientOwner,
  subscribeSessionQueryClientRetirement
} from "../../apps/web/src/api/session-query-client.ts";

const PROJECT_ID = "018f0000-0000-7000-8000-000000000021";
const PROJECT_KEY = qk.project(PROJECT_ID);

interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve: ((value: T) => void) | undefined;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  if (resolve === undefined) throw new Error("deferred 未初始化");
  return { promise, resolve };
}

describe("session QueryClient ownership", () => {
  it("退休通知失败仍清空旧缓存并通知新 session，最后显式报告失败", () => {
    const owner = createSessionQueryClientOwner(() => createAppQueryClient("browser"));
    const oldClient = owner.getSnapshot().client;
    oldClient.setQueryData(PROJECT_KEY, { title: "旧账号" });
    const after = vi.fn();
    const observer = vi.fn();
    subscribeSessionQueryClientRetirement(oldClient, () => {
      throw new Error("退订失败");
    });
    subscribeSessionQueryClientRetirement(oldClient, after);
    owner.subscribe(observer);
    expect(() => owner.rotateSession()).toThrow(AggregateError);
    expect(oldClient.getQueryData(PROJECT_KEY)).toBeUndefined();
    expect(owner.getSnapshot().generation).toBe(1);
    expect(after).toHaveBeenCalledTimes(1);
    expect(observer).toHaveBeenCalledTimes(1);
    owner.getSnapshot().client.clear();
  });

  it("轮换 identity 并以 generation key remount，活跃 observer 不再展示旧正文", () => {
    const owner = createSessionQueryClientOwner(() => createAppQueryClient("browser"));
    const retiredClient = owner.getSnapshot().client;
    retiredClient.setQueryData(PROJECT_KEY, { title: "旧账号项目" });
    let mounts = 0;
    let unmounts = 0;

    function Probe(): ReactElement {
      const query = useQuery({
        queryKey: PROJECT_KEY,
        queryFn: () => Promise.resolve({ title: "不得自动读取" }),
        enabled: false
      });
      useEffect(() => {
        mounts += 1;
        return () => {
          unmounts += 1;
        };
      }, []);
      return createElement("div", { "data-testid": "project-title" }, query.data?.title ?? "EMPTY");
    }

    const view = render(
      createElement(SessionQueryClientProvider, {
        owner,
        children: createElement(Probe)
      })
    );
    const retiredQuery = retiredClient.getQueryCache().find({ queryKey: PROJECT_KEY });
    expect(screen.getByTestId("project-title")).toHaveTextContent("旧账号项目");
    expect(retiredQuery?.getObserversCount()).toBe(1);

    act((): void => {
      owner.rotateSession();
    });

    const current = owner.getSnapshot();
    expect(current.generation).toBe(1);
    expect(current.client).not.toBe(retiredClient);
    expect(current.client.getQueryData(PROJECT_KEY)).toBeUndefined();
    expect(screen.getByTestId("project-title")).toHaveTextContent("EMPTY");
    expect(retiredQuery?.getObserversCount()).toBe(0);
    expect({ mounts, unmounts }).toEqual({ mounts: 2, unmounts: 1 });

    view.unmount();
    retiredClient.clear();
    current.client.clear();
    expect(unmounts).toBe(2);
  });

  it("pending mutation 在轮换后完成 callback，也只能回填退休 client", async () => {
    const owner = createSessionQueryClientOwner(() => createAppQueryClient("browser"));
    const retiredClient = owner.getSnapshot().client;
    const result = deferred<string>();
    const observer = new MutationObserver(retiredClient, {
      mutationFn: () => result.promise,
      onSuccess: (value) => {
        retiredClient.setQueryData(PROJECT_KEY, { title: value });
      }
    });

    const mutation = observer.mutate(undefined);
    const currentClient = owner.rotateSession().client;
    result.resolve("迟到回填");
    await expect(mutation).resolves.toBe("迟到回填");

    expect(retiredClient.getQueryData(PROJECT_KEY)).toEqual({ title: "迟到回填" });
    expect(currentClient.getQueryData(PROJECT_KEY)).toBeUndefined();
    retiredClient.clear();
    currentClient.clear();
  });

  it("factory 试图复用已退休 client 时 fail loud，且不推进 generation", () => {
    const client = createAppQueryClient("browser");
    const factory = vi.fn(() => client);
    const owner = createSessionQueryClientOwner(factory);

    expect(() => owner.rotateSession()).toThrow(SessionQueryClientContractError);
    expect(owner.getSnapshot()).toEqual({ generation: 0, client });
    expect(factory).toHaveBeenCalledTimes(2);
    client.clear();
  });

  it("轮换与新 owner 均拒绝先前会话的退休 client", () => {
    const first = createAppQueryClient("browser");
    const second = createAppQueryClient("browser");
    const factory = vi
      .fn(() => first)
      .mockReturnValueOnce(first)
      .mockReturnValueOnce(second);
    const owner = createSessionQueryClientOwner(factory);
    owner.rotateSession();
    expect(() => owner.rotateSession()).toThrow(SessionQueryClientContractError);
    expect(() => createSessionQueryClientOwner(() => first)).toThrow(SessionQueryClientContractError);
    expect(owner.getSnapshot()).toEqual({ generation: 1, client: second });
    second.clear();
  });
});
