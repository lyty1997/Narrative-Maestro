/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：限定原站登录的三种用途，不接受设备设置码。
 */
interface Identity {
  readonly email: string;
  readonly password: string;
}
export type OriginInput =
  | Identity
  | (Identity & { readonly invite_code: string })
  | (Identity & { readonly activation_code: string });
