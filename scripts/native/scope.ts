/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：同一委托确认授权后，按原作品、材料和章核对后续结果，禁止换书或从书目升权。
 */

import type { CliSessionStatus, CliMaterial } from "@narrative-maestro/shared";
import type { Result } from "../maestro/results.ts";

export type Approved = Extract<CliSessionStatus, { scope: string }>;
const material = (m: CliMaterial) => [m.kind, m.id, m.revision];
export function identity(status: Approved) {
  return JSON.stringify([
    status.binding.device_name,
    status.scope,
    ...(status.scope === "project"
      ? [
          status.grant_id,
          status.project_id,
          status.chapter_id,
          status.basis_id,
          status.materials.map(material),
          status.allow,
          status.director_chat,
          status.history_message_ids
        ]
      : "grant_id" in status
        ? [status.grant_id]
        : [])
  ]);
}
export function checkScope(active: Approved, result: Result): void {
  if ("binding" in result) {
    if (identity(active) !== identity(result)) throw new Error("授权已变化");
    return;
  }
  if (active.scope === "catalog") {
    if (!("items" in result || ("project_id" in result && "updated_at" in result)))
      throw new Error("书目许可不能读取正文或回执");
    return;
  }
  if (
    ("basis_id" in result && result.basis_id !== active.basis_id) ||
    ("project_id" in result && result.project_id !== active.project_id) ||
    ("chapter_id" in result && result.chapter_id !== active.chapter_id) ||
    ("items" in result && result.items.some((item) => item.project_id !== active.project_id)) ||
    ("messages" in result && result.pending_turn && result.pending_turn.basis_id !== active.basis_id) ||
    ("question" in result &&
      JSON.stringify(result.materials.map(material)) !== JSON.stringify(active.materials.map(material)))
  )
    throw new Error("作品或授权依据不一致");
}
