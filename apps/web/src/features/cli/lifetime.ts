/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：把外部协作页面的读写固定在打开时的登录，关闭或换号后阻断迟到的操作。
 */

import { createUuidV7 } from "@narrative-maestro/shared";
import { getDefaultAuthEpochCoordinator } from "../../api/browser-auth-epoch-platform.ts";
import { createIdempotencyKey, type BrowserGeneratedOperationType } from "../../api/idempotency.ts";
import type { CliMutation } from "./api.ts";
export const grantChangeEvent = (projectId: string): string => "nm:cli-grant-changed:" + projectId;
export function announceGrantChange(scope: string, retired: string | null): void {
  window.dispatchEvent(new CustomEvent(grantChangeEvent(scope), { detail: retired }));
}
export interface CliLifetime {
  readonly signal: AbortSignal;
  readonly close: () => void;
  readonly check: () => void;
}
export function beginCliLifetime(): CliLifetime & { readonly epochId: string } {
  const auth = getDefaultAuthEpochCoordinator();
  const lease = auth.captureLease();
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, lease.signal]);
  return {
    epochId: lease.epochId,
    signal,
    close: () => {
      controller.abort();
    },
    check() {
      signal.throwIfAborted();
      auth.assertCurrent(lease);
    }
  };
}
export function cliMutation(
  owner: CliLifetime,
  scope: BrowserGeneratedOperationType,
  previous?: CliMutation
): CliMutation {
  owner.check();
  if (
    previous &&
    (!previous.context.idempotencyKey.startsWith(scope + ":") || previous.assertActive !== owner.check)
  )
    throw new Error("操作身份不属于当前授权窗口");
  return {
    context: {
      traceId: previous?.context.traceId ?? createUuidV7(),
      signal: AbortSignal.any([owner.signal, AbortSignal.timeout(30000)]),
      idempotencyKey: previous?.context.idempotencyKey ?? createIdempotencyKey(scope)
    },
    assertActive: owner.check
  };
}
