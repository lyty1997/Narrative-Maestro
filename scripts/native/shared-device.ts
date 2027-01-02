/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：仅从本机已核验的设备登记选择分次协议，不接受命令参数改变版本。
 */

import { dirname, join } from "node:path";
import { DEVICE_BYTES } from "@narrative-maestro/shared";
import { sharedEntries } from "../../packages/core/src/pairing/endpoint.ts";
import { deviceRequest } from "../../packages/core/src/services/cli-device.ts";
import { checkedBytes, directory, inspect } from "./files.ts";
import type { Registration } from "./package.ts";

export function sharedDevice(row: Registration): boolean {
  const target = row.entry.target;
  if (target?.kind !== "ssh") return false;
  const dir = join(dirname(dirname(row.path)), "devices", target.device_id);
  if (!inspect(dir)) return false;
  const path = join(directory(dir), "request.json");
  return !!inspect(path) && sharedEntries(deviceRequest(checkedBytes(path, DEVICE_BYTES)).data);
}
