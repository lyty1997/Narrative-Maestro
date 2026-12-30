/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在换包、安装和退役前按同一对专用来宾核对清单，独立保留各端实测检查。
 */
import { z } from "zod";
import { parseUniqueJson } from "@narrative-maestro/shared";
import { guard, inventory, type Inventory } from "./lab.ts";

// 固定登记值不由待运行的候选提供。E01 对主机公钥文本取摘要，SSH 另核对二进制指纹。
export const writerAddress = "192.168.0.164";
export const clientAddress = "192.168.0.168";
export const writerInstance = "f08d2de2-0bfe-45ec-8f01-81e3c3a257f1";
const clientInstance = "35d23f71-14f3-4621-a6ff-ec6451273084";
const writerKey = "a80cd622338b5ecedf8b1a137196f5132555015cbdbec8f8a44f013286d1fe51";

// 通用 E01 夹具允许不同实例。实际双机的甲乙是同一来宾的不同账号，顺序不可交换。
export const dedicatedSlot = inventory.refine(
  (s) =>
    s.writer === writerAddress &&
    s.linux.instance === writerInstance &&
    s.linux.user === "nm-lab-writer" &&
    s.hostKey === writerKey &&
    s.windows.instance === clientInstance &&
    s.windowsB.instance === clientInstance &&
    s.windows.user === "nm-lab-a" &&
    s.windowsB.user === "nm-lab-b"
);

export const batchManifest = z.strictObject({
  slot: dedicatedSlot,
  runner: z.string().regex(/^runner[0-9]{1,3}$/u),
  release: z.string().regex(/^e03[a-z0-9]+$/u),
  previous: z.strictObject({ run: inventory.shape.slot, deviceHash: z.hash("sha256") }).optional(),
  script: z.hash("sha256"),
  check: z.hash("sha256")
});

export function parseLabRecord<T>(bytes: Uint8Array, schema: z.ZodType<T>): T {
  guard(bytes.length <= 64 * 1024);
  return schema.parse(parseUniqueJson(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
}

export function desktopSlot(bytes: Uint8Array, run: string, user: string): Inventory {
  const slot = parseLabRecord(bytes, dedicatedSlot);
  guard(slot.slot === run && (user === slot.windows.user || user === slot.windowsB.user));
  return user === slot.windows.user ? slot : { ...slot, windows: slot.windowsB, windowsB: slot.windows };
}
