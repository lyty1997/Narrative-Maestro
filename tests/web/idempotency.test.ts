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

const BROWSER_GENERATED_OPERATION_TYPES = OPERATION_TYPES.filter(
  (scope) =>
    scope !== "chapter.review" &&
    scope !== "cli.contribution.create" &&
    scope !== "cli.director.reply" &&
    scope !== "cli.grant.renew" &&
    scope !== "cli.grant.end"
);
const SERVER_DERIVED_REVIEW_KEY = "chapter.review:00000000-0000-7000-8000-000000000001";

describe("Web idempotency helper", () => {
  it("shared ABI 派生的浏览器 scope 都生成 <scope>:<uuidv7>", () => {
    for (const scope of BROWSER_GENERATED_OPERATION_TYPES) {
      const key = createIdempotencyKey(scope);
      expect(key.startsWith(`${scope}:`)).toBe(true);
      expect(IdempotencyKeySchema.safeParse(key).success).toBe(true);
      expect(parseIdempotencyKey(key)).toBe(key);
    }
  });

  it.each([
    "cli.contribution.create",
    "cli.director.reply",
    "cli.grant.renew",
    "cli.grant.end",
    "cli.draft.adopt",
    "chapter.draft.save",
    "material.version.read"
  ])("网页拒绝为外部助手、普通暂存或读取生成和解析 %s 操作号", (scope) => {
    const key = scope + ":00000000-0000-7000-8000-000000000001";
    expect(() => {
      Reflect.apply(createIdempotencyKey, undefined, [scope]);
    }).toThrow();
    expect(() => parseIdempotencyKey(key)).toThrow();
  });
  it("网页为一份活动生成一次操作号，核对原请求时保留原键", () => {
    const key = createIdempotencyKey("cli.grant.activity");
    expect(parseIdempotencyKey(key)).toBe(key);
    expect(createIdempotencyKey("cli.grant.activity")).not.toBe(key);
  });
  it("允许浏览器生成用户审核决定 key", () => {
    const key = createIdempotencyKey("chapter.review.decision.create");
    expect(key.startsWith("chapter.review.decision.create:")).toBe(true);
  });

  it("类型绕过后仍拒绝由后端事件身份派生的 chapter.review key", () => {
    expect(() => {
      Reflect.apply(createIdempotencyKey, undefined, ["chapter.review"]);
    }).toThrow();
    expect(IdempotencyKeySchema.safeParse(SERVER_DERIVED_REVIEW_KEY).success).toBe(false);
    expect(() => parseIdempotencyKey(SERVER_DERIVED_REVIEW_KEY)).toThrow();
  });

  it.each([
    "chapter.draft.adoption:00000000-0000-7000-8000-000000000001",
    "material.confirmation:00000000-0000-7000-8000-000000000001",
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
