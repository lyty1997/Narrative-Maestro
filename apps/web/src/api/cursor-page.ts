/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：校验列表响应的分页元数据与实际 GET 请求一致。
 */

import type { PageMeta } from "./client.ts";

export type CursorPageFailure =
  | "missing_page_meta"
  | "page_cursor_mismatch"
  | "page_limit_mismatch"
  | "page_has_more_mismatch"
  | "invalid_next_cursor";

export class CursorPageContractError extends Error {
  override readonly name: string = "CursorPageContractError";

  constructor(
    readonly reason: CursorPageFailure,
    message: string
  ) {
    super(message);
  }
}

export function validateCursorPageMeta(
  page: PageMeta | undefined,
  request: Readonly<{ cursor?: string; limit: number }>,
  itemCount: number,
  ErrorType = CursorPageContractError
): PageMeta {
  if (page === undefined) throw new ErrorType("missing_page_meta", "列表成功响应缺少 page 元数据");
  if (page.cursor !== (request.cursor ?? null)) {
    throw new ErrorType("page_cursor_mismatch", "page.cursor 与本页请求的 cursor 不一致");
  }
  if (page.limit !== request.limit) {
    throw new ErrorType("page_limit_mismatch", "page.limit 与请求的 limit 不一致");
  }
  if (page.has_more !== (page.next_cursor !== null)) {
    throw new ErrorType("page_has_more_mismatch", "has_more 与 next_cursor 不一致");
  }
  if (
    page.next_cursor !== null &&
    (!page.next_cursor || page.next_cursor === page.cursor || itemCount === 0)
  ) {
    throw new ErrorType("invalid_next_cursor", "非终页必须有数据以及可推进的 next_cursor");
  }
  return page;
}
