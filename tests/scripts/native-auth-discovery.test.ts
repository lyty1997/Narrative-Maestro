/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证多网卡发现共用一次等待，单网卡失败和中断不遗留监听。
 */

import { expect, it, vi } from "vitest";
import { discover } from "../../packages/core/src/pairing/discovery.ts";
import type * as Endpoint from "../../packages/core/src/pairing/endpoint.ts";

const probe = vi.hoisted(() => ({
  opened: vi.fn(),
  stop: vi.fn(),
  destroy: vi.fn(),
  delay: vi.fn(() => Promise.resolve())
}));
vi.mock("node:timers/promises", () => ({ setTimeout: probe.delay }));
vi.mock("../../packages/core/src/pairing/endpoint.ts", async (original) => ({
  ...(await original<typeof Endpoint>()),
  localHosts: () => ["10.1.1.1", "192.168.1.2", "192.168.1.2", "172.16.0.1"]
}));
vi.mock("../../packages/core/node_modules/bonjour-service/dist/index.js", () => ({
  default: class {
    readonly host: string;
    constructor(options: { interface: string }) {
      this.host = options.interface;
      probe.opened(options);
    }
    find(query: unknown, receive: (answer: { referer: { address: string }; port: number }) => void) {
      if (this.host === "10.1.1.1") throw new Error("网卡已断开");
      expect(query).toEqual({ type: "nm-pair", protocol: "tcp" });
      for (const address of ["127.0.0.1", "192.168.1.3"]) receive({ referer: { address }, port: 43627 });
      return { stop: probe.stop };
    }
    destroy = probe.destroy;
  }
}));

it.each([true, false])("多网卡共用等待窗口并清理资源，中断 %s", async (cancel) => {
  vi.clearAllMocks();
  const signal = new AbortController().signal;
  if (cancel) probe.delay.mockRejectedValueOnce(new Error("取消"));
  const result = discover(signal);
  if (cancel) await expect(result).rejects.toThrow("取消");
  else await expect(result).resolves.toEqual([{ host: "192.168.1.3", port: 43627 }]);
  expect(probe.opened).toHaveBeenCalledTimes(3);
  expect(probe.opened).toHaveBeenCalledWith({ interface: "192.168.1.2", bind: "0.0.0.0", disableIPv6: true });
  expect(probe.delay).toHaveBeenCalledExactlyOnceWith(2500, undefined, { signal });
  expect(probe.stop).toHaveBeenCalledTimes(2);
  expect(probe.destroy).toHaveBeenCalledTimes(3);
});
