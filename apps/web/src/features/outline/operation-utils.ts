/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：复用大纲操作所需的通用 JSON 与取消等待基元。
 */
export {
  equalOperationJson as equalOutlineJson,
  freezeOperationJson as freezeOutlineJson,
  waitForOperation as waitForOutlineOperation,
  waitForWriteOperation
} from "../../api/operation-utils.ts";
