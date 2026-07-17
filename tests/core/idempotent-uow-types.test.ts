/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证幂等工作单元编译期类型约束的核心行为、类型契约与回归场景。
 */

/**
 * #26 幂等 UoW 选项类型收紧的**编译期**契约测试：用 @ts-expect-error 锁定「非法「E ↔ externalEffect」组合
 * 类型层不可达」。纯类型断言（无 PG）——真正的守卫在 tsc（pnpm typecheck，include 含 tests/**）：若哪天收紧被
 * 移除（externalEffect 退回与 E 无关的可选属性），被守卫行不再报错，tsc 会因「未使用的 @ts-expect-error」而失败。
 * 运行时 it 仅占位。
 */
import { describe, expect, it } from "vitest";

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

// 公共骨架（省 externalEffect / compensate）。as const 使 operationType 收窄为合法 OperationType 字面量
//（不加则推断成 string，无法赋给 OperationType 联合，反而误伤合法用例）。
const skeleton = {
  operationType: "project.create",
  idempotencyKey: "k",
  requestHash: "h",
  successStatus: 201,
  resourceType: "project",
  resourceIdOf: (result: Snap) => result.id,
  toSnapshot: (r: Snap): unknown => r
} as const;

describe("#26 IdempotentUowOptions 类型收紧（@ts-expect-error 编译期守卫）", () => {
  it("非法「E 与 externalEffect 组合」类型层不可达（断言在编译期，it 仅占位）", () => {
    // ① 合法：E=undefined（默认）→ NoEffect → 无 externalEffect。
    const legalNoEffect: IdempotentUowOptions<Snap> = { ...skeleton };
    // ② 合法：E=Sha → WithEffect → 提供 externalEffect。
    const legalWithEffect: IdempotentUowOptions<Snap, Sha> = {
      ...skeleton,
      externalEffect: () => Promise.resolve({ sha: "x" })
    };
    // ③ 合法：C=RecoveryContext → operationContext 必填，externalEffect 第二参得到已收窄的 C。
    const legalWithContext: IdempotentUowOptions<Snap, Sha, RecoveryContext> = {
      ...skeleton,
      operationContext: {
        initialValue: { id: "stable" },
        decode: () => ({ id: "stable" })
      },
      externalEffect: (_ctx, operationContext) => Promise.resolve({ sha: operationContext.id })
    };
    // ④ 非法：钉死非 undefined E 却省略 externalEffect → WithEffect 缺必填属性。
    // @ts-expect-error #26：E=Sha 落 WithEffect，externalEffect 必填，省略即编译失败。
    const illegalMissing: IdempotentUowOptions<Snap, Sha> = { ...skeleton };
    // ⑤ 非法：E=undefined（NoEffect）却塞 externalEffect → NoEffect 的 externalEffect 只能是 undefined。
    const illegalUnexpected: IdempotentUowOptions<Snap> = {
      ...skeleton,
      // @ts-expect-error #26：NoEffect 变体不接受 externalEffect（只能缺省 / undefined）。
      externalEffect: () => Promise.resolve(undefined)
    };
    // ⑥ 非法：C 非 undefined 却漏 operationContext，不能让 effect 在运行期收到伪造的 undefined。
    // @ts-expect-error #73：恢复上下文类型非 undefined 时 operationContext 必填。
    const illegalMissingContext: IdempotentUowOptions<Snap, Sha, RecoveryContext> = {
      ...skeleton,
      externalEffect: () => Promise.resolve({ sha: "x" })
    };
    // ⑦ 非法：纯 PG（NoEffect）路径不接受 operationContext，避免保存永远不会被消费的执行身份。
    const illegalContextWithoutEffect: IdempotentUowOptions<Snap, undefined, RecoveryContext> = {
      ...skeleton,
      // @ts-expect-error #73：NoEffect 变体的 operationContext 只能缺省 / undefined。
      operationContext: {
        initialValue: { id: "unused" },
        decode: () => ({ id: "unused" })
      }
    };
    // 运行时占位：变量均被引用避免 no-unused-vars；真正断言是上面的 @ts-expect-error。
    expect([
      legalNoEffect,
      legalWithEffect,
      legalWithContext,
      illegalMissing,
      illegalUnexpected,
      illegalMissingContext,
      illegalContextWithoutEffect
    ]).toHaveLength(7);
  });
});
