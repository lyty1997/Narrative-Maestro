/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：区分 HTTP 取得响应前的网络失败与取得响应后的读取中断。
 */

/** 仅由 fetch 边界在尚未取得 HTTP Response 时创建；原始浏览器错误保存在 cause。 */
export class ApiPreResponseNetworkError extends Error {
  override readonly name = "ApiPreResponseNetworkError";

  constructor(cause: TypeError) {
    super("API 请求在取得 HTTP Response 前发生网络失败", { cause });
  }
}

/** 已收到响应头，不能套用未收到响应时的 query retry，也不能从残缺的 body 推断写入结果。 */
export class ApiResponseReadError extends Error {
  override readonly name = "ApiResponseReadError";

  constructor(
    readonly httpStatus: number,
    cause: unknown
  ) {
    super("API 响应体读取中断", { cause });
  }
}
