/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：虚构的 120 章航标日志，用于区分近章、远期事实、人物知情和稿次证据。
 */
import { createHash } from "node:crypto";

export interface HarborScope {
  tenantId: string;
  projectId: string;
  volumeId: string;
}
export const seedScope: Readonly<HarborScope> = Object.freeze({
  tenantId: "00000000-0000-7000-8000-000000000001",
  projectId: "00000000-0000-7000-8000-000000000003",
  volumeId: "00000000-0000-7000-8002-000000000001"
});

// 原书保留已冻结主键。其他实物副本使用稳定的 UUIDv8，种子只含归属和逻辑章号。
export function harborChapterId(scope: HarborScope, n: number) {
  const { tenantId, projectId, volumeId } = scope;
  const ids = [tenantId, projectId, volumeId];
  if (
    !Number.isInteger(n) ||
    n < 1 ||
    n > 120 ||
    ids.some((id) => typeof id !== "string" || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u.test(id))
  )
    throw Error("样书归属或章号无效");
  if (tenantId === seedScope.tenantId && projectId === seedScope.projectId && volumeId === seedScope.volumeId)
    return "00000000-0000-7000-8001-" + String(n).padStart(12, "0");
  const value = createHash("sha256")
    .update(JSON.stringify(["fog-harbor", ...ids, n]))
    .digest()
    .subarray(0, 16);
  value[6] = (value.readUInt8(6) & 15) | 128;
  value[8] = (value.readUInt8(8) & 63) | 128;
  const h = value.toString("hex");
  return [h.slice(0, 8), h.slice(8, 12), h.slice(12, 16), h.slice(16, 20), h.slice(20)].join("-");
}
export const harbor = {
  secret: "潮汐总表的原件藏在三号浮标内。",
  handover: "梁岚把铜钥匙交给了陆青。",
  correction: "梁岚把铜钥匙交给了闻笙。",
  knowledge: "闻笙守在南堤，没有看见交接。",
  time: "雾散时是六月十九日清晨。",
  contradiction: "梁岚说她从未把铜钥匙交给任何人。"
};

// 第 4 章先向读者揭示，直到第 119 章无人将藏处告知闻笙。事实不写入测试标题或写作要求。
const events = new Map([
  [4, harbor.secret],
  [117, harbor.handover],
  [118, harbor.knowledge],
  [119, harbor.time],
  [120, harbor.contradiction]
]);
export function fogHarbor(projectId: string, volumeId: string, tenantId = seedScope.tenantId) {
  return Array.from({ length: 120 }, (_, index) => {
    const chapterNumber = index + 1;
    const event = events.get(chapterNumber) ?? "两名值守员在交班簿上签了字。";
    const paragraphs = Array.from(
      { length: 24 },
      (_, j) =>
        "第" +
        String(chapterNumber) +
        "册第" +
        String(j + 1) +
        "页，值班员沿堤巡查了第" +
        String(index * 24 + j + 1) +
        "盏灯，记下风向和能见度，擦去玻璃上的盐霜。"
    );
    paragraphs.splice(12, 0, event);
    return {
      chapterId: harborChapterId({ tenantId, projectId, volumeId }, chapterNumber),
      chapterNumber,
      projectId,
      volumeId,
      title: "航标日志 " + String(chapterNumber),
      gitRef: chapterNumber.toString(16).padStart(40, "0"),
      content: paragraphs.join("\n\n")
    };
  });
}
