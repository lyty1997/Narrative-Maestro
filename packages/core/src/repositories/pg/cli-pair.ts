/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：通过受限函数登记与识别委托，系统连接不承载作品正文。
 */

import { sql } from "drizzle-orm";
import { z } from "zod";
import {
  CliAssistantSchema,
  UuidSchema,
  type CliBeginPayload,
  type SshDevice
} from "@narrative-maestro/shared";
import type { TenantContext } from "../../context.ts";
import type { DbTransaction } from "../../db/transaction.ts";
import type { CliIdentityReader, CliSessionProof, CliPrincipal, CliPreviewRecord } from "../cli-pair.ts";
import { pairConflict } from "./cli-common.ts";

const instant = z.union([z.date(), z.string()]).pipe(z.coerce.date());

export class PgCliIdentityReader implements CliIdentityReader {
  constructor(private readonly tx: DbTransaction) {}
  async devicesReady(devices: readonly SshDevice[]): Promise<boolean> {
    // 只查当前受管文件中的公开身份。单条语句使用同一数据库快照，空登记也核实环境可用。
    const ids = devices.map(({ deviceId, fingerprint }) => ({ id: deviceId, fingerprint }));
    const [row] = await this.tx.execute(sql`SELECT NOT EXISTS (
      SELECT FROM jsonb_to_recordset(${JSON.stringify(ids)}::jsonb) AS d(id uuid,fingerprint text)
      WHERE public.cli_connected_device(d.fingerprint,NULL) IS DISTINCT FROM d.id
    ) AS ready`);
    return row?.["ready"] === true;
  }
  async connectedDevice(fingerprint: string, independentSession: string | null): Promise<string | null> {
    const [row] = await this.tx.execute(
      sql`SELECT public.cli_connected_device(${fingerprint},${independentSession}::uuid) AS device`
    );
    return UuidSchema.nullable().parse(row?.["device"]);
  }

  async resolve(pairCode: string): Promise<TenantContext | null> {
    const rows = await this.tx.execute(sql`SELECT tenant_id, user_id FROM public.cli_principal(${pairCode})`);
    const row = rows[0];
    return row
      ? { tenantId: UuidSchema.parse(row["tenant_id"]), userId: UuidSchema.parse(row["user_id"]) }
      : null;
  }

  async begin(source: CliSessionProof, input: CliBeginPayload) {
    if (
      source.channel &&
      input.mode === "foreground" &&
      source.channel.foregroundSession !== source.sessionId
    ) {
      // 不同 SSH 连接可能同时收到同一待确认申请。事务锁使第二条连接看见首次登记，
      // 即使首次登记的进程已退出，也不能把它当作原连接的重试。锁键不含任何凭据。
      await this.tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtext('cli.foreground'),hashtext(${source.sessionId}))`
      );
      const prior = await this.inspect(source);
      if (prior && "pendingUntil" in prior) return null;
    }
    const [row] = await this.tx
      .execute(
        sql`SELECT public.cli_begin_pair(
        ${source.sessionId}::uuid,${source.channel?.deviceId ?? null}::uuid,${input.entry_id}::uuid,
        ${input.assistant},${input.mode},${source.pairCode},${source.proofDigest}
      ) AS deadline`
      )
      .catch(pairConflict);
    return instant.nullable().parse(row?.["deadline"]);
  }

  async preview(code: string): Promise<CliPreviewRecord | null> {
    const [row] = await this.tx.execute(sql`SELECT * FROM public.cli_preview_pair(${code})`);
    return row
      ? {
          sessionId: UuidSchema.parse(row["session_id"]),
          deviceName: z.string().min(1).parse(row["device_name"]),
          assistant: CliAssistantSchema.parse(row["assistant"]),
          pendingUntil: instant.parse(row["pending_until"])
        }
      : null;
  }

  async inspect(source: CliSessionProof): Promise<CliPrincipal | null> {
    const { channel } = source;
    const [row] = await this.tx.execute(sql`SELECT * FROM public.cli_pair_principal(
        ${source.sessionId}::uuid,${channel?.deviceId ?? null}::uuid,${source.pairCode},${source.proofDigest}
      )`);
    if (!row) return null;
    if (
      channel !== null &&
      !channel.entries.some((e) => e.entryId === row["entry_id"] && e.assistant === row["assistant"])
    )
      return null;
    if (row["pending_until"] !== null) return { pendingUntil: instant.parse(row["pending_until"]) };
    return {
      actor: { tenantId: UuidSchema.parse(row["tenant_id"]), userId: UuidSchema.parse(row["user_id"]) }
    };
  }
}
