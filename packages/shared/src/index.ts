/**
 * @narrative-maestro/shared 公共出口。
 *
 * 前后端共享的 wire DTO + zod schema + 错误码 ABI + 枚举词表。
 * `packages/core` 只 import 这里的词表（枚举/标量/错误码），不 import wire DTO（F6/F7 分层）。
 */
export * from "./api/common.ts";
export * from "./api/errors.ts";
export * from "./id.ts";
export * from "./api/auth.ts";
export * from "./api/projects.ts";
export * from "./api/chapters.ts";
export * from "./api/rules.ts";
