/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证 Web 幂等 key helper 只接受 shared OperationType ABI 并生成 UUIDv7 identity。
 */

import { describe, expect, it } from "vitest";

import { OPERATION_TYPES } from "@narrative-maestro/shared";

import {
  createIdempotencyKey,
  IdempotencyKeySchema,
  parseIdempotencyKey
} from "../../apps/web/src/api/idempotency.ts";

describe("Web idempotency helper", () => {
  it("shared ABI 中每个 scope 都生成 <scope>:<uuidv7>", () => {
    for (const scope of OPERATION_TYPES) {
      const key = createIdempotencyKey(scope);
      expect(key.startsWith(`${scope}:`)).toBe(true);
      expect(IdempotencyKeySchema.safeParse(key).success).toBe(true);
      expect(parseIdempotencyKey(key)).toBe(key);
    }
  });

  it.each([
    "project.update:00000000-0000-7000-8000-000000000001",
    "project.create:00000000-0000-4000-8000-000000000001",
    "project.create:not-a-uuid",
    "project.create:",
    ""
  ])("stale scope 或非 UUIDv7 key fail loud：%s", (key) => {
    expect(IdempotencyKeySchema.safeParse(key).success).toBe(false);
    expect(() => parseIdempotencyKey(key)).toThrow();
  });
});
