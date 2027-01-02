/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：统一单书授权请求摘要、数据库比较和写入的截止精度。
 */

// 带时区的绝对时间已在入口校验。使用与回读相同的 UTC 毫秒，禁止先交给 PG 解析，
// 否则六位以上的小数可能先被数据库舍入到下一毫秒。
export function grantInstant(value: string): string {
  return new Date(value).toISOString();
}
