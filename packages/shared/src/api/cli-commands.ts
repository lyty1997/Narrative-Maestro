/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：逐行协作命令只接收业务字段。传输证明和登记身份由客户端另行附加。
 */

import { z } from "zod";
import { UuidSchema } from "./common.ts";
import {
  CliContributionRequestSchema,
  CliDirectorChatSchema,
  CliDirectorReplySchema,
  CliOperationIdSchema,
  CliProjectSearchSchema
} from "./cli.ts";

const paging = {
  limit: z.int().positive().optional(),
  cursor: z
    .string()
    .regex(/^[A-Za-z0-9_-]{1,2048}$/u)
    .optional()
};
export const CliCommandSchema = z.union([
  z.strictObject({ op: z.literal("director.history"), ...paging }),
  CliDirectorChatSchema.extend({ op: z.literal("director.chat"), operation_id: CliOperationIdSchema }),
  CliDirectorReplySchema.extend({
    op: z.literal("director.reply"),
    operation_id: CliOperationIdSchema,
    turn_id: UuidSchema.toLowerCase()
  }),
  z.strictObject({ op: z.literal("project.list"), ...paging }),
  z.strictObject({ op: z.literal("project.search"), q: CliProjectSearchSchema, ...paging }),
  z.strictObject({ op: z.literal("project.show"), project_id: UuidSchema.toLowerCase() }),
  z.strictObject({ op: z.literal("status") }),
  z.strictObject({ op: z.literal("context") }),
  z.strictObject({ op: z.literal("exit") }),
  z.strictObject({ op: z.literal("receipt"), operation_id: CliOperationIdSchema }),
  CliContributionRequestSchema.extend({ op: z.literal("submit"), operation_id: CliOperationIdSchema })
]);
// 仅已核验 v3 通道允许省略声明，旧版请求仍严格要求 executor。
export const CliSharedCommandSchema = z.union([
  CliCommandSchema,
  CliDirectorReplySchema.omit({ executor: true })
    .extend({
      op: z.literal("director.reply"),
      operation_id: CliOperationIdSchema,
      turn_id: UuidSchema.toLowerCase()
    })
    .transform((value) => ({ ...value, executor: undefined }))
]);
export type CliCommand = z.infer<typeof CliSharedCommandSchema>;
