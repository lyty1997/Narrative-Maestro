/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：以纯编译期断言验证幂等工作单元选项的副作用与恢复上下文类型组合。
 */

/**
 * #26/#73 幂等 UoW 选项类型守卫。
 *
 * 本文件由 tsconfig 的 tests 目录 include 纳入 `pnpm typecheck`，但不匹配 Vitest 的测试文件命名，
 * 因而不会伪装成运行时测试。若类型约束被放宽，下面的 @ts-expect-error 会因不再命中错误而让 tsc 失败。
 */
import type { IdempotentUowOptions } from "@narrative-maestro/core";

interface Snap {
  id: string;
}

interface Sha {
  sha: string;
}

interface RecoveryContext {
  id: string;
}

const skeleton = {
  operationType: "project.create",
  idempotencyKey: "k",
  requestHash: "h",
  successStatus: 201,
  resourceType: "project",
  resourceIdOf: (result: Snap) => result.id,
  toSnapshot: (result: Snap): unknown => result
} as const;

const legalNoEffect: IdempotentUowOptions<Snap> = { ...skeleton };

const legalWithEffect: IdempotentUowOptions<Snap, Sha> = {
  ...skeleton,
  externalEffect: () => Promise.resolve({ sha: "x" })
};

const legalWithContext: IdempotentUowOptions<Snap, Sha, RecoveryContext> = {
  ...skeleton,
  operationContext: {
    initialValue: { id: "stable" },
    decode: () => ({ id: "stable" })
  },
  recoverCommittedResult: () => Promise.resolve({ kind: "not_found" }),
  externalEffect: (_ctx, operationContext) => Promise.resolve({ sha: operationContext.id })
};

// @ts-expect-error #26：E=Sha 时 externalEffect 必填。
const illegalMissingEffect: IdempotentUowOptions<Snap, Sha> = { ...skeleton };

const illegalUnexpectedEffect: IdempotentUowOptions<Snap> = {
  ...skeleton,
  // @ts-expect-error #26：NoEffect 变体不接受 externalEffect。
  externalEffect: () => Promise.resolve(undefined)
};

// @ts-expect-error #73：恢复上下文类型非 undefined 时 operationContext 必填。
const illegalMissingContext: IdempotentUowOptions<Snap, Sha, RecoveryContext> = {
  ...skeleton,
  externalEffect: () => Promise.resolve({ sha: "x" })
};

const illegalContextWithoutEffect: IdempotentUowOptions<Snap, undefined, RecoveryContext> = {
  ...skeleton,
  // @ts-expect-error #73：NoEffect 变体不接受不会被消费的 operationContext。
  operationContext: {
    initialValue: { id: "unused" },
    decode: () => ({ id: "unused" })
  }
};

const illegalRecoveryWithoutContext: IdempotentUowOptions<Snap, Sha> = {
  ...skeleton,
  externalEffect: () => Promise.resolve({ sha: "x" }),
  // @ts-expect-error #94：没有稳定 operationContext 时不得注册已提交结果恢复器。
  recoverCommittedResult: () => Promise.resolve({ kind: "not_found" })
};

// 防止 lint 将编译期样本判为未使用；这里没有运行时测试或行为断言。
export {
  legalNoEffect,
  legalWithEffect,
  legalWithContext,
  illegalMissingEffect,
  illegalUnexpectedEffect,
  illegalMissingContext,
  illegalContextWithoutEffect,
  illegalRecoveryWithoutContext
};
