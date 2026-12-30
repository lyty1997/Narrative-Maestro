/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在固定的 root 目录下复核本机受管服务套接字，不信任传送请求提供的任何地址。
 */

import { lstatSync } from "node:fs";
import { owner } from "../remote/system.ts";
import { guard } from "./lab.ts";
import { entrySocket, type EntryScope } from "./managed-service-entry-policy.ts";
export function entryDevice(scope: EntryScope) {
  owner("/run", true);
  const s = lstatSync(entrySocket);
  guard(s.isSocket() && s.uid === 0 && s.gid === scope.uid && (s.mode & 0o7777) === 0o660 && s.nlink === 1);
  return s;
}
