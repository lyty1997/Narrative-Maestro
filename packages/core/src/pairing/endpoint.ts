/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：限定设备配对地址和共享设备的四个入口。
 */

import { isIPv4 } from "node:net";
import { networkInterfaces } from "node:os";
import { z } from "zod";
import type { DeviceRequest } from "@narrative-maestro/shared";

export const assistants = ["codex", "antigravity", "claude_code", "external_agent"] as const;
export function sharedEntries({ entries }: DeviceRequest): boolean {
  return (
    entries.length === assistants.length &&
    assistants.every((assistant, i) => entries[i]?.assistant === assistant)
  );
}
export function privateHost(host: string): boolean {
  return isIPv4(host) && /^(?:10|192\.168|172\.(?:1[6-9]|2[0-9]|3[01]))\./u.test(host);
}
export function localHosts(): string[] {
  return [
    ...new Set(
      Object.values(networkInterfaces()).flatMap((links) =>
        (links ?? []).filter((n) => !n.internal && privateHost(n.address)).map((n) => n.address)
      )
    )
  ];
}
export const endpoint = z.strictObject({
  host: z.string().refine(privateHost),
  port: z.number().int().min(1024).max(65535)
});
export type Endpoint = z.infer<typeof endpoint>;
export const enrollmentFrame = z.strictObject({ host: endpoint.shape.host, request: z.string().max(32768) });
export const enrollmentReply = z.strictObject({ answer: z.string().max(32768) });
