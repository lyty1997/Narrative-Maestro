/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证 Director 主 turn 共享租约的 key、owner CAS、连接代次与续租资源安全。
 */

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  DIRECTOR_MAIN_TURN_LEASE_RENEW_INTERVAL_MS,
  DIRECTOR_MAIN_TURN_LEASE_TTL_MS,
  DirectorLeaseRenewalAlreadyStartedError,
  DirectorMainTurnLeaseContractError,
  DirectorMainTurnLeaseUnavailableError,
  createDirectorMainTurnLeaseService
} from "@narrative-maestro/core";
import type { DirectorMainTurnLease, ValkeyClient, ValkeyUnavailableListener } from "@narrative-maestro/core";

const TENANT = "018f0000-0000-7000-8000-000000000001";
const OTHER_TENANT = "018f0000-0000-7000-8000-000000000002";
const CONVERSATION = "018f0000-0000-7000-8000-000000000011";
const OTHER_CONVERSATION = "018f0000-0000-7000-8000-000000000012";
const OWNER = "01980000-0000-7000-8000-000000000001";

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

  emitUnavailable(error: Error): void {
    this.#ready = false;
    this.#epoch += 1;
    for (const listener of [...this.#listeners]) listener(error);
  }

  recover(): void {
    this.#ready = true;
  }
}

afterEach(() => {
  vi.useRealTimers();
});

async function acquired(client: FakeValkeyClient): Promise<{
  readonly service: ReturnType<typeof createDirectorMainTurnLeaseService>;
  readonly lease: DirectorMainTurnLease;
}> {
  const service = createDirectorMainTurnLeaseService({ client, createOwnerToken: () => OWNER });
  const result = await service.acquire(TENANT, CONVERSATION);
  if (!result.acquired) throw new Error("fixture acquire 应成功");
  return { service, lease: result.lease };
}

describe("Director main turn lease", () => {
  it("使用确认的 tenant/conversation 精确 key 与固定 NX/PX，并把活跃争用返回为未取得", async () => {
    const client = new FakeValkeyClient();
    client.setNxPx.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    const service = createDirectorMainTurnLeaseService({ client, createOwnerToken: () => OWNER });

    const first = await service.acquire(TENANT, CONVERSATION);
    const second = await service.acquire(TENANT, CONVERSATION);
    expect(first).toMatchObject({
      acquired: true,
      lease: {
        key: `nm:v1:lease:director-main:${TENANT}:${CONVERSATION}`,
        ownerToken: OWNER,
        connectionEpoch: 0
      }
    });
    expect(second).toEqual({ acquired: false });
    expect(client.setNxPx).toHaveBeenNthCalledWith(
      1,
      `nm:v1:lease:director-main:${TENANT}:${CONVERSATION}`,
      OWNER,
      DIRECTOR_MAIN_TURN_LEASE_TTL_MS
    );
    await service.close();
  });

  it("tenant 或 conversation 不同即隔离为不同协调域", async () => {
    const client = new FakeValkeyClient();
    const service = createDirectorMainTurnLeaseService({ client, createOwnerToken: () => OWNER });
    await service.acquire(TENANT, CONVERSATION);
    await service.acquire(OTHER_TENANT, CONVERSATION);
    await service.acquire(TENANT, OTHER_CONVERSATION);
    expect(client.setNxPx.mock.calls.map(([key]) => key)).toEqual([
      `nm:v1:lease:director-main:${TENANT}:${CONVERSATION}`,
      `nm:v1:lease:director-main:${OTHER_TENANT}:${CONVERSATION}`,
      `nm:v1:lease:director-main:${TENANT}:${OTHER_CONVERSATION}`
    ]);
    await service.close();
  });

  it("SET NX 成功后连接 epoch 改变时，以 owner token 尽力释放刚取得的孤儿租约", async () => {
    const client = new FakeValkeyClient();
    client.setNxPx.mockImplementationOnce(() => {
      client.emitUnavailable(new Error("socket reset after SET"));
      client.recover();
      return Promise.resolve(true);
    });
    const service = createDirectorMainTurnLeaseService({ client, createOwnerToken: () => OWNER });

    await expect(service.acquire(TENANT, CONVERSATION)).rejects.toThrow(/连接代次发生变化/);
    expect(client.eval).toHaveBeenCalledTimes(1);
    expect(client.eval.mock.calls[0]?.[0]).toContain("DEL");
    expect(client.eval.mock.calls[0]?.[1]).toEqual([`nm:v1:lease:director-main:${TENANT}:${CONVERSATION}`]);
    expect(client.eval.mock.calls[0]?.[2]).toEqual([OWNER]);
    await service.close();
  });

  it("把 readiness 检查后的 Valkey 命令失败统一翻译为协调依赖不可用", async () => {
    const client = new FakeValkeyClient();
    const commandError = new Error("SET NX socket timeout");
    client.setNxPx.mockRejectedValueOnce(commandError);
    const service = createDirectorMainTurnLeaseService({ client, createOwnerToken: () => OWNER });

    await expect(service.acquire(TENANT, CONVERSATION)).rejects.toMatchObject({
      name: "DirectorMainTurnLeaseUnavailableError",
      cause: commandError
    });
    await expect(service.acquire(TENANT, CONVERSATION)).resolves.toMatchObject({ acquired: true });
    client.eval.mockRejectedValueOnce(commandError);
    const acquiredLease = await service.acquire(TENANT, OTHER_CONVERSATION);
    if (!acquiredLease.acquired) throw new Error("测试租约应成功");
    await expect(service.isOwner(acquiredLease.lease)).rejects.toBeInstanceOf(
      DirectorMainTurnLeaseUnavailableError
    );
    client.eval.mockResolvedValueOnce("invalid-reply");
    await expect(service.isOwner(acquiredLease.lease)).rejects.toBeInstanceOf(
      DirectorMainTurnLeaseContractError
    );
    await service.close();
  });

  it("renew/isOwner/release 都以 owner token 单条 Lua CAS，owner token 不充当 fencing revision", async () => {
    const client = new FakeValkeyClient();
    const { service, lease } = await acquired(client);
    client.eval.mockResolvedValueOnce(1).mockResolvedValueOnce(0).mockResolvedValueOnce(1);

    await expect(service.renew(lease)).resolves.toBe(true);
    await expect(service.isOwner(lease)).resolves.toBe(false);
    await expect(service.release(lease)).resolves.toBe(true);
    expect(client.eval.mock.calls[0]?.[0]).toContain("PEXPIRE");
    expect(client.eval.mock.calls[0]?.[2]).toEqual([OWNER, String(DIRECTOR_MAIN_TURN_LEASE_TTL_MS)]);
    expect(client.eval.mock.calls[1]?.[0]).toContain('redis.call("GET"');
    expect(client.eval.mock.calls[2]?.[0]).toContain("DEL");
    await service.close();
  });

  it("连接 epoch 变化立即终止监督器，恢复后旧 lease 仍 fail-closed", async () => {
    vi.useFakeTimers();
    const client = new FakeValkeyClient();
    const { service, lease } = await acquired(client);
    const supervisor = service.startRenewal(lease);
    const failure = new Error("socket reset");

    client.emitUnavailable(failure);
    await expect(supervisor.outcome).resolves.toEqual({ kind: "dependency_unavailable", error: failure });
    expect(vi.getTimerCount()).toBe(0);
    client.recover();
    await expect(service.isOwner(lease)).rejects.toThrow(/连接代次已变化/);
    await service.close();
  });

  it("续租不可重入、同一 handle 只有一个 supervisor，close 幂等清理 timer", async () => {
    vi.useFakeTimers();
    const client = new FakeValkeyClient();
    const { service, lease } = await acquired(client);
    let settle: (value: unknown) => void = () => undefined;
    const pending = new Promise<unknown>((resolve) => {
      settle = resolve;
    });
    client.eval.mockImplementationOnce(async () => pending).mockResolvedValue(1);
    const supervisor = service.startRenewal(lease);
    expect(() => service.startRenewal(lease)).toThrow(DirectorLeaseRenewalAlreadyStartedError);

    await vi.advanceTimersByTimeAsync(DIRECTOR_MAIN_TURN_LEASE_RENEW_INTERVAL_MS * 3);
    expect(client.eval).toHaveBeenCalledTimes(1);
    settle(1);
    await vi.advanceTimersByTimeAsync(0);
    const firstClose = service.close();
    expect(service.close()).toBe(firstClose);
    await firstClose;
    await expect(supervisor.outcome).resolves.toEqual({ kind: "stopped" });
    expect(vi.getTimerCount()).toBe(0);
  });
});
