/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证 Director side lease 的 state-aware CAS、连接代次失权与 timer 清理。
 */

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  DIRECTOR_SIDE_TURN_LEASE_RENEW_INTERVAL_MS,
  DIRECTOR_SIDE_TURN_LEASE_TTL_MS,
  DirectorSideTurnLeaseContractError,
  DirectorSideTurnLeaseUnavailableError,
  createDirectorSideTurnLeaseService,
  type DirectorSideTurnLease,
  type ValkeyClient,
  type ValkeyUnavailableListener
} from "@narrative-maestro/core";

const lease: DirectorSideTurnLease = {
  tenantId: "018f0000-0000-7000-8000-000000000001",
  sideThreadId: "018f0000-0000-7000-8000-000000000002",
  projectId: "018f0000-0000-7000-8000-000000000003",
  conversationId: "018f0000-0000-7000-8000-000000000004",
  taskId: "018f0000-0000-7000-8000-000000000005",
  ownerToken: "018f0000-0000-7000-8000-000000000006",
  expectedRevision: 2,
  hardExpiresAt: new Date("2026-08-24T02:00:00.000Z"),
  stateExpiresAt: new Date("2026-08-24T00:30:00.000Z"),
  metaKey:
    "nm:v1:director-side:meta:018f0000-0000-7000-8000-000000000001:018f0000-0000-7000-8000-000000000002",
  stateKey:
    "nm:v1:director-side:state:018f0000-0000-7000-8000-000000000001:018f0000-0000-7000-8000-000000000002",
  leaseKey:
    "nm:v1:lease:director-side:018f0000-0000-7000-8000-000000000001:018f0000-0000-7000-8000-000000000002",
  connectionEpoch: 0
};

class FakeValkey implements ValkeyClient {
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
  readonly setNxPx = vi.fn<() => Promise<boolean>>(() => Promise.resolve(true));
  readonly eval = vi.fn<
    (script: string, keys: readonly string[], args: readonly string[]) => Promise<unknown>
  >(() => Promise.resolve(1));
  readonly close = vi.fn<() => Promise<void>>(() => Promise.resolve());
  subscribeUnavailable(listener: ValkeyUnavailableListener): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }
  fail(error: Error): void {
    this.#ready = false;
    this.#epoch += 1;
    for (const listener of [...this.#listeners]) listener(error);
  }
}

afterEach(() => vi.useRealTimers());

describe("Director side turn lease", () => {
  it("renew/isOwner 同时校验 meta/state/task/revision/owner，release 只做 owner CAS", async () => {
    const client = new FakeValkey();
    const service = createDirectorSideTurnLeaseService({ client });
    client.eval.mockResolvedValueOnce(1).mockResolvedValueOnce(0).mockResolvedValueOnce(1);
    await expect(service.renew(lease)).resolves.toBe(true);
    await expect(service.isOwner(lease)).resolves.toBe(false);
    await expect(service.release(lease)).resolves.toBe(true);
    expect(client.eval.mock.calls[0]?.[1]).toEqual([lease.metaKey, lease.stateKey, lease.leaseKey]);
    expect(client.eval.mock.calls[0]?.[2]).toEqual([
      lease.ownerToken,
      lease.taskId,
      String(lease.expectedRevision),
      String(DIRECTOR_SIDE_TURN_LEASE_TTL_MS)
    ]);
    expect(client.eval.mock.calls[2]?.[1]).toEqual([lease.leaseKey]);
    await service.close();
  });

  it("把 owner-check 命令失败翻译为协调依赖不可用，并保留 Lua 契约错误", async () => {
    const client = new FakeValkey();
    const service = createDirectorSideTurnLeaseService({ client });
    const commandError = new Error("EVAL socket timeout");
    client.eval.mockRejectedValueOnce(commandError);

    await expect(service.isOwner(lease)).rejects.toMatchObject({
      name: "DirectorSideTurnLeaseUnavailableError",
      cause: commandError
    });
    client.eval.mockResolvedValueOnce("invalid-reply");
    await expect(service.isOwner(lease)).rejects.toBeInstanceOf(DirectorSideTurnLeaseContractError);
    client.eval.mockRejectedValueOnce(commandError);
    await expect(service.release(lease)).rejects.toBeInstanceOf(DirectorSideTurnLeaseUnavailableError);
    await service.close();
  });

  it("Valkey 断线立即使监督器失权，close 幂等清空 timer", async () => {
    vi.useFakeTimers();
    const client = new FakeValkey();
    const service = createDirectorSideTurnLeaseService({ client });
    const supervisor = service.startRenewal(lease);
    const failure = new Error("socket reset");
    client.fail(failure);
    await expect(supervisor.outcome).resolves.toEqual({
      kind: "dependency_unavailable",
      error: failure
    });
    expect(vi.getTimerCount()).toBe(0);
    await expect(service.isOwner(lease)).rejects.toThrow(/连接代次已变化/);
    const firstClose = service.close();
    expect(service.close()).toBe(firstClose);
    await firstClose;
  });

  it("续租调用未结束时不重入，service close 等待在途 Promise", async () => {
    vi.useFakeTimers();
    const client = new FakeValkey();
    let resolveEval: (value: unknown) => void = () => undefined;
    client.eval.mockImplementationOnce(
      () =>
        new Promise<unknown>((resolve) => {
          resolveEval = resolve;
        })
    );
    const service = createDirectorSideTurnLeaseService({ client });
    service.startRenewal(lease);
    await vi.advanceTimersByTimeAsync(DIRECTOR_SIDE_TURN_LEASE_RENEW_INTERVAL_MS * 2);
    expect(client.eval).toHaveBeenCalledTimes(1);
    const closing = service.close();
    resolveEval(1);
    await closing;
    expect(vi.getTimerCount()).toBe(0);
  });
});
