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
  type RemovedDevice,
  type SshDevice
} from "@narrative-maestro/shared";
import type { TenantContext } from "../../context.ts";
import type { DbTransaction } from "../../db/transaction.ts";
import type {
  CliEndPrincipal,
  DeviceOwner,
  CliIdentityReader,
  DeviceStates,
  CliSessionProof,
  CliPrincipal,
  CliPreviewRecord
} from "../cli-pair.ts";
import { enrollment } from "../../services/cli-device.ts";
import { checkChannel, useShared } from "./cli-channel.ts";
import { pairConflict } from "./cli-common.ts";

const instant = z.union([z.date(), z.string()]).pipe(z.coerce.date());

export class PgCliIdentityReader implements CliIdentityReader {
  constructor(private readonly tx: DbTransaction) {}
  async resolveEnd(source: CliSessionProof, operationId: string): Promise<CliEndPrincipal | null> {
    const { channel } = source;
    await useShared(this.tx, source);
    const [row] = await this.tx.execute(sql`SELECT * FROM public.cli_end_principal(
        ${source.sessionId}::uuid, ${channel?.deviceId ?? null}::uuid, ${source.pairCode}, ${source.proofDigest}, ${operationId}::uuid)`);
    if (!row || !checkChannel(source, row)) return null;
    return {
      actor: { tenantId: UuidSchema.parse(row["tenant_id"]), userId: UuidSchema.parse(row["user_id"]) },
      entryId: UuidSchema.nullable().parse(row["entry_id"]),
      grantId: UuidSchema.parse(row["grant_id"]),
      projectId: UuidSchema.nullable().parse(row["project_id"])
    };
  }
  async deviceStates(
    devices: readonly SshDevice[],
    removed: readonly RemovedDevice[]
  ): Promise<DeviceStates | null> {
    // 对照同一快照。已移除的记录仍要验证禁用，不能把未知身份误报为已移除。
    const active = devices.map((device) => {
      const data = enrollment(device)?.request.data;
      return {
        id: device.deviceId,
        fingerprint: device.fingerprint,
        label: data?.device_name,
        hello: data?.hello_public_key
      };
    });
    const ids = [
      ...active,
      ...removed.map(({ deviceId, fingerprint }) => ({ id: deviceId, fingerprint, removed: true }))
    ];
    const rows = await this.tx.execute(sql`SELECT d.id, d.removed,
 CASE WHEN public.cli_disabled_device(d.id,d.fingerprint,coalesce(d.removed,false)) THEN 'disabled'
      ELSE public.cli_device_state(d.id,d.fingerprint,d.label,d.hello) END AS state
 FROM jsonb_to_recordset(${JSON.stringify(ids)}::jsonb) AS d(id uuid,fingerprint text,label text,hello text,removed boolean)`);
    const pending: string[] = [],
      disabled: string[] = [];
    for (const row of rows) {
      if (row["removed"] === true) {
        if (row["state"] !== "disabled") return null;
      } else if (row["state"] === "pending") pending.push(UuidSchema.parse(row["id"]));
      else if (row["state"] === "disabled") disabled.push(UuidSchema.parse(row["id"]));
      else if (row["state"] !== "connected") return null;
    }
    return { pending, disabled };
  }
  async disableDevice(device: SshDevice): Promise<boolean> {
    const [row] = await this.tx.execute(sql`SELECT public.cli_disable_device(
    ${device.deviceId}::uuid,${device.fingerprint},${!!enrollment(device)}) AS disabled`);
    return row?.["disabled"] === true;
  }
  async clearDevice(device: SshDevice): Promise<boolean> {
    const [row] = await this.tx.execute(sql`SELECT public.cli_clear_device(
    ${device.deviceId}::uuid,${device.fingerprint}) AS cleared`);
    return row?.["cleared"] === true;
  }
  async activateDevice(device: SshDevice, owner?: DeviceOwner): Promise<boolean> {
    const linked = enrollment(device);
    if (!linked) return false;
    const { device_name, hello_public_key } = linked.request.data;
    const [row] = await this.tx.execute(sql`SELECT public.cli_activate_device(
 ${device.deviceId}::uuid,${device.fingerprint},${device_name},${hello_public_key ?? null}) AS active`);
    if (row?.["active"] !== true) return false;
    if (owner) {
      const [bound] = await this.tx.execute(sql`SELECT public.cli_bind_device_account(
        ${device.deviceId}::uuid,${owner.tenantId}::uuid,${owner.userId}::uuid,${owner.loginDigest}) AS bound`);
      if (bound?.["bound"] !== true) throw new Error("设备归属未核实");
    }
    return true;
  }
  async connectedDevice(fingerprint: string, independentSession: string | null): Promise<string | null> {
    const [row] = await this.tx.execute(
      sql`SELECT public.cli_connected_device(${fingerprint},${independentSession}::uuid) AS device`
    );
    return UuidSchema.nullable().parse(row?.["device"]);
  }

  async webOwner(deviceId: string, fingerprint: string): Promise<TenantContext | null> {
    const rows = await this.tx.execute(
      sql`SELECT tenant_id, user_id FROM public.cli_web_owner(${deviceId}::uuid,${fingerprint})`
    );
    const row = rows[0];
    return rows.length === 1 && row
      ? { tenantId: UuidSchema.parse(row["tenant_id"]), userId: UuidSchema.parse(row["user_id"]) }
      : null;
  }

  async resolve(pairCode: string): Promise<TenantContext | null> {
    const rows = await this.tx.execute(sql`SELECT tenant_id, user_id FROM public.cli_principal(${pairCode})`);
    const row = rows[0];
    return row
      ? { tenantId: UuidSchema.parse(row["tenant_id"]), userId: UuidSchema.parse(row["user_id"]) }
      : null;
  }

  async begin(source: CliSessionProof, input: CliBeginPayload) {
    if (!("entry_id" in input)) {
      if (!source.shared || !source.channel) return null;
      await useShared(this.tx, source);
      const [pair] = await this.tx
        .execute(
          sql`SELECT public.cli_begin_shared_pair(
        ${source.sessionId}::uuid,${source.channel.deviceId}::uuid,${source.pairCode},${source.proofDigest}
      ) AS deadline`
        )
        .catch(pairConflict);
      return instant.nullable().parse(pair?.["deadline"]);
    }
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

  async preview(code: string, actor?: TenantContext): Promise<CliPreviewRecord | null> {
    if (actor) {
      await useShared(this.tx, { shared: true });
      const [shared] = await this.tx.execute(
        sql`SELECT * FROM public.cli_preview_shared_pair(${code},${actor.tenantId}::uuid,${actor.userId}::uuid)`
      );
      if (shared)
        return {
          sessionId: UuidSchema.parse(shared["session_id"]),
          deviceName: z.string().min(1).parse(shared["device_name"]),
          assistant: null,
          pendingUntil: instant.parse(shared["pending_until"])
        };
      await this.tx.execute(sql`SELECT set_config('app.cli_protocol','2',true)`);
    }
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
    await useShared(this.tx, source);
    const [row] = await this.tx.execute(sql`SELECT * FROM public.cli_pair_principal(
        ${source.sessionId}::uuid,${channel?.deviceId ?? null}::uuid,${source.pairCode},${source.proofDigest}
      )`);
    if (!row || !checkChannel(source, row)) return null;
    if (row["pending_until"] !== null) return { pendingUntil: instant.parse(row["pending_until"]) };
    return {
      actor: { tenantId: UuidSchema.parse(row["tenant_id"]), userId: UuidSchema.parse(row["user_id"]) }
    };
  }
}
