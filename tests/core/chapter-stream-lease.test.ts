/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证章节 streaming 短租约的 key、Lua CAS、连接代次与续租资源安全。
 */

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  CHAPTER_STREAM_LEASE_RENEW_INTERVAL_MS,
  CHAPTER_STREAM_LEASE_TTL_MS,
  createChapterStreamLeaseService,
  LeaseRenewalAlreadyStartedError
} from "@narrative-maestro/core";
import type { ChapterStreamLease, ValkeyClient, ValkeyUnavailableListener } from "@narrative-maestro/core";

const TENANT_A = "018f0000-0000-7000-8000-000000000001";
const TENANT_B = "018f0000-0000-7000-8000-000000000002";
const CHAPTER_A = "018f0000-0000-7000-8000-000000000011";
const CHAPTER_B = "018f0000-0000-7000-8000-000000000012";
const OWNER_A = "01980000-0000-7000-8000-000000000001";

class FakeValkeyClient implements ValkeyClient {
  #ready = true;
  #epoch = 0;
  readonly #listeners = new Set<ValkeyUnavailableListener>();

  get isReady(): boolean {
    return this.#ready;
  }

  get connectionEpoch(): number {
    return this.#epoch;
  }

  readonly ping = vi.fn<() => Promise<string>>(() => Promise.resolve("PONG"));
  readonly setNxPx = vi.fn<(key: string, value: string, ttlMs: number) => Promise<boolean>>(() =>
    Promise.resolve(true)
  );
  readonly eval = vi.fn<
    (script: string, keys: readonly string[], args: readonly string[]) => Promise<unknown>
  >(() => Promise.resolve(1));
  readonly close = vi.fn<() => Promise<void>>(() => {
    this.#ready = false;
    return Promise.resolve();
  });

  subscribeUnavailable(listener: ValkeyUnavailableListener): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  emitUnavailable(error = new Error("Valkey disconnected")): void {
    this.#ready = false;
    this.#epoch += 1;
    for (const listener of [...this.#listeners]) listener(error);
  }

  recover(): void {
    this.#ready = true;
  }

  becomeNotReadyWithoutEpoch(): void {
    this.#ready = false;
  }
}

afterEach(() => {
  vi.useRealTimers();
});

async function acquiredLease(client: FakeValkeyClient): Promise<{
  readonly service: ReturnType<typeof createChapterStreamLeaseService>;
  readonly lease: ChapterStreamLease;
}> {
  const service = createChapterStreamLeaseService({ client, createOwnerToken: () => OWNER_A });
  const result = await service.acquire(TENANT_A, CHAPTER_A);
  if (!result.acquired) throw new Error("fixture acquire 应成功");
  return { service, lease: result.lease };
}

describe("Chapter streaming lease primitives", () => {
  it("acquire 使用 tenant/chapter 双层命名空间与固定 NX/PX 30s；争用不伪装成功", async () => {
    const client = new FakeValkeyClient();
    client.setNxPx.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    const service = createChapterStreamLeaseService({ client, createOwnerToken: () => OWNER_A });

    const first = await service.acquire(TENANT_A, CHAPTER_A);
    const second = await service.acquire(TENANT_A, CHAPTER_A);
    expect(first).toMatchObject({
      acquired: true,
      lease: {
        key: `nm:v1:lease:chapter-stream:${TENANT_A}:${CHAPTER_A}`,
        ownerToken: OWNER_A,
        connectionEpoch: 0
      }
    });
    expect(second).toEqual({ acquired: false });
    expect(client.setNxPx).toHaveBeenNthCalledWith(
      1,
      `nm:v1:lease:chapter-stream:${TENANT_A}:${CHAPTER_A}`,
      OWNER_A,
      CHAPTER_STREAM_LEASE_TTL_MS
    );
    await service.close();
  });

  it("不同 tenant 或 chapter 生成不同 key，不共享租约命名空间", async () => {
    const client = new FakeValkeyClient();
    const service = createChapterStreamLeaseService({ client, createOwnerToken: () => OWNER_A });

    await service.acquire(TENANT_A, CHAPTER_A);
    await service.acquire(TENANT_B, CHAPTER_A);
    await service.acquire(TENANT_A, CHAPTER_B);
    expect(client.setNxPx.mock.calls.map(([key]) => key)).toEqual([
      `nm:v1:lease:chapter-stream:${TENANT_A}:${CHAPTER_A}`,
      `nm:v1:lease:chapter-stream:${TENANT_B}:${CHAPTER_A}`,
      `nm:v1:lease:chapter-stream:${TENANT_A}:${CHAPTER_B}`
    ]);
    await service.close();
  });

  it("SET 成功回包后若连接已不再 ready，不向调用方交付不可信租约", async () => {
    const client = new FakeValkeyClient();
    client.setNxPx.mockImplementationOnce(() => {
      client.becomeNotReadyWithoutEpoch();
      return Promise.resolve(true);
    });
    const service = createChapterStreamLeaseService({ client, createOwnerToken: () => OWNER_A });

    await expect(service.acquire(TENANT_A, CHAPTER_A)).rejects.toThrow(/acquire 完成期间/);
    await service.close();
  });

  it("renew / owner-check / release 均只走单条 Lua，分别执行 PEXPIRE / 比较 / DEL", async () => {
    const client = new FakeValkeyClient();
    const { service, lease } = await acquiredLease(client);
    client.eval.mockResolvedValueOnce(1).mockResolvedValueOnce(0).mockResolvedValueOnce(1);

    await expect(service.renew(lease)).resolves.toBe(true);
    await expect(service.isOwner(lease)).resolves.toBe(false);
    await expect(service.release(lease)).resolves.toBe(true);
    const renewCall = client.eval.mock.calls[0];
    const ownerCall = client.eval.mock.calls[1];
    const releaseCall = client.eval.mock.calls[2];
    expect(renewCall?.[0]).toContain("PEXPIRE");
    expect(renewCall?.[1]).toEqual([lease.key]);
    expect(renewCall?.[2]).toEqual([OWNER_A, String(CHAPTER_STREAM_LEASE_TTL_MS)]);
    expect(ownerCall?.[0]).toContain('redis.call("GET"');
    expect(releaseCall?.[0]).toContain("DEL");
    expect(releaseCall?.[2]).toEqual([OWNER_A]);
    await service.close();
  });

  it("连接断开即通知续租监督器；即使随后恢复，旧 epoch 的 renew 仍 fail-closed", async () => {
    vi.useFakeTimers();
    const client = new FakeValkeyClient();
    const { service, lease } = await acquiredLease(client);
    const supervisor = service.startRenewal(lease);

    const failure = new Error("socket reset");
    client.emitUnavailable(failure);
    await expect(supervisor.outcome).resolves.toEqual({ kind: "dependency_unavailable", error: failure });
    expect(vi.getTimerCount()).toBe(0);

    client.recover();
    await expect(service.renew(lease)).rejects.toThrow(/连接代次已变化/);
    await service.close();
  });

  it("10s 续租不可重入：上一条 EVAL 未 settle 时不启动下一轮", async () => {
    vi.useFakeTimers();
    const client = new FakeValkeyClient();
    const { service, lease } = await acquiredLease(client);
    let resolveRenew: (value: unknown) => void = () => undefined;
    const pending = new Promise<unknown>((resolve) => {
      resolveRenew = resolve;
    });
    client.eval.mockImplementationOnce(async () => pending).mockResolvedValue(1);
    const supervisor = service.startRenewal(lease);

    await vi.advanceTimersByTimeAsync(CHAPTER_STREAM_LEASE_RENEW_INTERVAL_MS);
    expect(client.eval).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(CHAPTER_STREAM_LEASE_RENEW_INTERVAL_MS * 3);
    expect(client.eval).toHaveBeenCalledTimes(1);

    resolveRenew(1);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(CHAPTER_STREAM_LEASE_RENEW_INTERVAL_MS - 1);
    expect(client.eval).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(client.eval).toHaveBeenCalledTimes(2);

    await supervisor.stop();
    await expect(supervisor.outcome).resolves.toEqual({ kind: "stopped" });
    await service.close();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("同一 lease 禁止启动两个续租监督器，close 会清理唯一 timer", async () => {
    vi.useFakeTimers();
    const client = new FakeValkeyClient();
    const { service, lease } = await acquiredLease(client);
    const supervisor = service.startRenewal(lease);
    expect(() => service.startRenewal(lease)).toThrow(LeaseRenewalAlreadyStartedError);

    const firstClose = service.close();
    const secondClose = service.close();
    expect(secondClose).toBe(firstClose);
    await firstClose;
    await expect(supervisor.outcome).resolves.toEqual({ kind: "stopped" });
    expect(vi.getTimerCount()).toBe(0);
  });
});
