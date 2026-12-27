/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在临时配对期间用 Bonjour 提示私网地址，不以发现结果判定身份。
 */

import Bonjour from "bonjour-service";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { endpoint, localHosts, type Endpoint } from "./endpoint.ts";

const type = "nm-pair";
export async function discover(signal: AbortSignal): Promise<Endpoint[]> {
  const results = new Map<string, Endpoint>();
  signal.throwIfAborted();
  // 多网卡 Windows 的默认组播出口可能是虚拟网卡。各私网 IPv4 地址独立发查询，
  // 接收仍需绑定通配地址。共用同一等待窗口，不探测未发布服务的主机。
  const stop: (() => void)[] = [];
  try {
    for (const host of new Set(localHosts())) {
      let mdns: Bonjour | undefined;
      try {
        const options = { interface: host, bind: "0.0.0.0", disableIPv6: true };
        const client = new Bonjour(options, () => undefined);
        mdns = client;
        const browser = client.find({ type, protocol: "tcp" }, (service) => {
          const parsed = endpoint.safeParse({ host: service.referer?.address, port: service.port });
          if (parsed.success && results.size < 16)
            results.set(parsed.data.host + ":" + String(parsed.data.port), parsed.data);
        });
        stop.push(() => {
          try {
            browser.stop();
          } finally {
            client.destroy();
          }
        });
      } catch {
        mdns?.destroy();
      }
    }
    if (stop.length) await delay(2500, undefined, { signal });
  } finally {
    for (const close of stop) close();
  }
  return [...results.values()];
}

export function announce({ host, port }: Endpoint): () => void {
  const name = "nm-" + randomUUID();
  // Linux 只绑定网卡的单播地址时收不到组播查询。接收地址限定为 mDNS 组，
  // 加入组播和发送仍只使用作者选择的网卡，不改变配对 TCP 的监听范围。
  const options = { interface: host, bind: "224.0.0.251", disableIPv6: true };
  const mdns = new Bonjour(options, () => undefined);
  try {
    const service = mdns.publish({
      type,
      name,
      host: name + ".local",
      port,
      protocol: "tcp",
      disableIPv6: true,
      probe: true
    });
    // 固定版本在异步探测结束后调用 records。只保留选中网卡的地址。
    const records = service.records.bind(service);
    service.records = () => records().filter((record) => record.type !== "A" || record.data === host);
    return () => {
      mdns.unpublishAll(() => {
        mdns.destroy();
      });
    };
  } catch {
    mdns.destroy();
    return () => undefined;
  }
}
