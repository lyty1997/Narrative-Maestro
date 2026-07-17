/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：按 UTF-8 字节计算章节正文的稳定 SHA-256 哈希。
 */

/**
 * content_hash 计算（A.11 / chapter-publish-spec §4.1 / eventstore-spec §8.2c）。
 *
 * `content_hash = sha256(章节正文)`（小写 hex）。它是「正文是否真的变了」的唯一判据，被两处共用且必须**字节级一致**：
 *   - P3 钩子：算待发布正文的 content_hash，写进 chapter.published 事件、并交给 commitFile 作幂等判据；
 *   - P2 commitFile：读 Gitea 当前文件正文，算其 content_hash 与传入值比对——相等即「内容没变」→ 复用既有 commit。
 * 两者若用不同的哈希实现/编码，复用判断会错乱（要么永不复用、白产生重复 commit，要么误判复用、漏提交真实改动）。
 * 故抽成单一函数作唯一真相源。
 *
 * core 是后端专用包，可用 node:crypto（与 request-hash.ts 同；shared/id.ts 用 Web Crypto 是为前端 bundle，不适用此处）。
 */
import { createHash } from "node:crypto";

/**
 * 对 UTF-8 文本算 sha256，返回小写 hex。
 * 显式标注 "utf8"：哈希的是字符串的 UTF-8 字节序列，与 Gitea 存储 / Buffer 解码口径一致，杜绝平台默认编码漂移。
 */
export function sha256Hex(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}
