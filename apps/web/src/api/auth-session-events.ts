/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：把业务 transport 观察到的 session 过期同步交给唯一 Auth consumer 收敛。
 */

export type AuthSessionExpiredListener = (error: unknown) => Promise<void>;

let activeListener: AuthSessionExpiredListener | undefined;

export class AuthSessionEventContractError extends Error {
  override readonly name = "AuthSessionEventContractError";
}

/** 根 Auth provider 是 browser realm 内唯一 session 状态 owner，重复注册必须 fail loud。 */
export function subscribeAuthSessionExpired(listener: AuthSessionExpiredListener): () => void {
  if (activeListener !== undefined) {
    throw new AuthSessionEventContractError("同一 browser realm 只能注册一个 session-expired consumer");
  }
  activeListener = listener;
  return () => {
    if (activeListener === listener) activeListener = undefined;
  };
}

export async function publishAuthSessionExpired(error: unknown): Promise<void> {
  await activeListener?.(error);
}
