/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：按实际传输、委托版本及受信通道核对业务请求，协议选择限当前事务。
 */

import { sql } from "drizzle-orm";
import type { DbTransaction } from "../../db/transaction.ts";
import type { CliSessionProof } from "../cli-pair.ts";

export async function useShared(tx: DbTransaction, input: { readonly shared?: boolean }) {
  if (input.shared) await tx.execute(sql`SELECT set_config('app.cli_protocol','3',true)`);
}

export function checkChannel(source: CliSessionProof, row: Record<string, unknown>): boolean {
  const { channel } = source;
  if (source.shared)
    return (
      channel !== null &&
      channel.foregroundSession === undefined &&
      row["entry_id"] === null &&
      row["assistant"] === null
    );
  return (
    row["entry_id"] != null &&
    row["assistant"] != null &&
    (!channel ||
      channel.entries.some((e) => e.entryId === row["entry_id"] && e.assistant === row["assistant"]))
  );
}
