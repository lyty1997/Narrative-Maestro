/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：定义由 HTTP transport 在取得 Response 前产生的名义错误，供上层安全判定 query retry。
 */

/** 仅由 fetch 边界在尚未取得 HTTP Response 时创建；原始浏览器错误保存在 cause。 */
export class ApiPreResponseNetworkError extends Error {
  override readonly name = "ApiPreResponseNetworkError";

  constructor(cause: TypeError) {
    super("API 请求在取得 HTTP Response 前发生网络失败", { cause });
  }
}
