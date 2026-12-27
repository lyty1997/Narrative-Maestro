/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：校验新版配对的助手、入口、登记及当前委托的状态响应。
 */

import { z } from "zod";
import { CliExecutorSchema, CliPairCodeSchema } from "../cli.ts";
import { IsoDateSchema, UuidSchema } from "./common.ts";
import { CliListedGrantSchema } from "./cli-history.ts";
import { CliCatalogGrantSchema, CliAccessSchema } from "./cli.ts";

export const CliAssistantSchema = CliExecutorSchema.exclude(["codex_subagent"]);
export const CliModeSchema = z.enum(["foreground", "independent"]);
export const CliBeginPayloadSchema = z.strictObject({
  entry_id: UuidSchema,
  assistant: CliAssistantSchema,
  pair_code: CliPairCodeSchema,
  mode: CliModeSchema
});
export const CliPairPendingSchema = z.strictObject({
  session_id: z.uuidv7(),
  pair_code: CliPairCodeSchema,
  pending_until: IsoDateSchema
});
export const CliSharedBeginSchema = z.strictObject({
  pair_code: CliPairCodeSchema,
  mode: z.literal("independent")
});
const legacyBinding = z.strictObject({
  session_id: z.uuidv7(),
  device_name: z.string().min(1),
  assistant: CliAssistantSchema,
  mode: CliModeSchema
});
const sharedBinding = legacyBinding.omit({ assistant: true }).extend({
  sharing: z.literal("device"),
  mode: z.literal("independent")
});
export const CliBindingSchema = z.union([legacyBinding, sharedBinding]);
export type CliBinding = z.infer<typeof CliBindingSchema>;
export type CliBeginPayload = z.infer<typeof CliBeginPayloadSchema> | z.infer<typeof CliSharedBeginSchema>;
export const CliPreviewRequestSchema = z.strictObject({ pair_code: CliPairCodeSchema });
export const CliPreviewSchema = z.union([
  legacyBinding.omit({ mode: true }).extend({ pending_until: IsoDateSchema }),
  sharedBinding.extend({ pending_until: IsoDateSchema })
]);
export type CliPreview = z.infer<typeof CliPreviewSchema>;
const optionalBinding = { binding: CliBindingSchema.nullable() };
export const CliBoundGrantSchema = CliListedGrantSchema.safeExtend(optionalBinding);
export const CliBoundCatalogGrantSchema = CliCatalogGrantSchema.extend(optionalBinding);
export type CliBoundGrant = z.infer<typeof CliBoundGrantSchema>;
export type CliBoundCatalogGrant = z.infer<typeof CliBoundCatalogGrantSchema>;
const bound = { binding: CliBindingSchema };
export const CliSessionStatusSchema = z.union([
  z.strictObject({ state: z.literal("pending"), pending_until: IsoDateSchema }),
  CliAccessSchema.options[0].safeExtend(bound),
  CliAccessSchema.options[1].extend({ binding: legacyBinding }),
  CliAccessSchema.options[1].extend({ binding: sharedBinding, grant_id: UuidSchema })
]);
export type CliSessionStatus = z.infer<typeof CliSessionStatusSchema>;
