/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在专用测试实例上逐轮核实移除记录，隔离业务数据和仅准备账号可读的禁用归档。
 */
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  readFileSync,
  renameSync,
  writeFileSync
} from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type postgres from "postgres";
import { SshFingerprintSchema } from "../../packages/shared/src/cli-connection.ts";
import { digest } from "../native/package.ts";
import { guard } from "./lab.ts";
import { trial } from "./live-link.ts";

const ref = z.object({ deviceId: z.uuid().lowercase(), fingerprint: SshFingerprintSchema });
const time = z.iso.datetime({ precision: 6 });
const row = ref.extend({ created: time, disabled: time }).strict();
export const references = z
  .array(ref)
  .max(8192)
  .transform((list) => {
    guard(
      new Set(list.map((v) => v.deviceId)).size === list.length &&
        new Set(list.map((v) => v.fingerprint)).size === list.length
    );
    return list.sort((a, b) => (a.deviceId < b.deviceId ? -1 : a.deviceId > b.deviceId ? 1 : 0));
  });
export type Refs = z.output<typeof references>;
export function referenceHash(value: unknown) {
  return digest(JSON.stringify(references.parse(value)));
}
const entries = z
  .array(row)
  .max(8192)
  .transform((list) => {
    references.parse(list);
    return list.sort((a, b) => (a.deviceId < b.deviceId ? -1 : a.deviceId > b.deviceId ? 1 : 0));
  });
const payload = z.strictObject({ machine: z.uuid(), run: trial, rows: entries });
const archive = payload.extend({ sha256: z.hash("sha256") });
type Archive = z.infer<typeof archive>;
const name = "disabled-devices.json";
const limit = 2 * 1024 * 1024;
export function parseHistory(raw: string, machine: string) {
  const value = archive.parse(JSON.parse(raw));
  const { sha256, ...body } = value;
  guard(
    value.machine === machine && raw === JSON.stringify(value) && digest(JSON.stringify(body)) === sha256
  );
  return value;
}
export function loadHistory(root: string, machine: string): Archive | undefined {
  const file = join(root, name);
  const info = lstatSync(file, { throwIfNoEntry: false });
  if (!info) return undefined;
  guard(info.isFile() && info.size <= limit);
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = fstatSync(fd);
    guard(
      stat.isFile() &&
        stat.dev === info.dev &&
        stat.ino === info.ino &&
        stat.size <= limit &&
        stat.nlink === 1 &&
        stat.uid === process.getuid?.() &&
        (stat.mode & 0o777) === 0o600
    );
    return parseHistory(readFileSync(fd, "utf8"), machine);
  } finally {
    closeSync(fd);
  }
}
export function verifyRetention(previous: Archive | undefined, current: unknown, expected: string) {
  const rows = entries.parse(current);
  const prior = previous?.rows ?? [];
  guard(referenceHash(rows) === expected && rows.length >= prior.length && rows.length <= prior.length + 2);
  const remaining = new Map(rows.map((r) => [r.deviceId, r]));
  for (const old of prior) guard(isDeepStrictEqual(remaining.get(old.deviceId), old));
  return rows;
}
export function saveHistory(
  root: string,
  machine: string,
  run: string,
  previous: Archive | undefined,
  current: unknown,
  expected: string
) {
  const rows = verifyRetention(previous, current, expected);
  guard(previous?.run !== run && isDeepStrictEqual(loadHistory(root, machine), previous));
  const body = payload.parse({ machine, run, rows });
  const next = { ...body, sha256: digest(JSON.stringify(body)) };
  const file = join(root, name);
  const tmp = file + "." + body.run;
  const raw = JSON.stringify(next);
  guard(Buffer.byteLength(raw) <= limit);
  writeFileSync(tmp, raw, { mode: 0o600, flag: "wx", flush: true });
  renameSync(tmp, file);
  const dir = openSync(root, "r");
  try {
    fsyncSync(dir);
  } finally {
    closeSync(dir);
  }
  guard(isDeepStrictEqual(loadHistory(root, machine), next));
}

// 查询全部设备。不要用 WHERE disabled_at 过滤掉需要阻止删卷的活动行。
// 用 UTC 文本保留 PostgreSQL 微秒精度，避免 JS Date 截断。
export async function disabledRows(tx: postgres.TransactionSql) {
  const rows = await tx`SELECT id AS "deviceId",ssh_key_fingerprint AS fingerprint,
    to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created,
    to_char(disabled_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS disabled,
    public.cli_disabled_device(id,ssh_key_fingerprint,true) AS clean
    FROM public.cli_devices ORDER BY id LIMIT 8193`;
  return entries.parse(
    rows.map(({ clean, ...item }) => {
      guard(clean === true);
      return item;
    })
  );
}
export async function restoreHistory(tx: postgres.TransactionSql, previous: Archive | undefined) {
  const rows = previous?.rows ?? [];
  const [empty] =
    await tx`SELECT NOT EXISTS(SELECT FROM public.cli_devices) AND NOT EXISTS(SELECT FROM public.users)
    AND NOT EXISTS(SELECT FROM public.tenants) AND NOT EXISTS(SELECT FROM public.projects)
    AND NOT EXISTS(SELECT FROM public.cli_pair_sessions) AS fresh`;
  guard(empty?.["fresh"] === true);
  // 入参也必须走 text。直接绑定 timestamptz 会让 postgres.js 先转为 Date，丢失后三位微秒。
  for (const r of rows) {
    await tx`INSERT INTO public.cli_devices(id,ssh_key_fingerprint,display_name,created_at,disabled_at)
          VALUES (${r.deviceId},${r.fingerprint},'已移除',${r.created}::text::timestamptz,${r.disabled}::text::timestamptz)`;
  }
  guard(isDeepStrictEqual(await disabledRows(tx), rows));
}
