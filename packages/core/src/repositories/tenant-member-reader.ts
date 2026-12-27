/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在租户事务内校验当前租户的成员身份。
 */

export interface TenantMemberReader {
  billingTimezone(): Promise<string>;
  isCurrentTenantMember(userId: string): Promise<boolean>;
}
