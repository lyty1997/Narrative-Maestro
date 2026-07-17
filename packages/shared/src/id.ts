/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：定义 UUIDv7 等共享标识符 schema 与品牌类型。
 */

/**
 * UUIDv7 生成（同构）：服务端 Repository 生成 event / usage 行 id、客户端灵感离线生成 id，共用此实现。
 * 用 Web Crypto（globalThis.crypto.getRandomValues），不依赖 node:crypto，避免把 node 内置模块带进前端 bundle。
 *
 * 布局（RFC 9562）：前 48 位 = Unix 毫秒时间戳（大端），version=7，variant=10，其余随机。
 * 时间有序 → 作主键时 B-tree 顺序插入、索引局部性好（这正是选 v7 而非 v4 的原因）。
 */
export function createUuidV7(): string {
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  // 用 DataView 读写定长字段：避开 noUncheckedIndexedAccess 对 TypedArray 下标的 `| undefined`。
  const view = new DataView(bytes.buffer);

  const ts = Date.now();
  // 48 位毫秒时间戳：高 16 位 + 低 32 位写入 byte 0..5。
  view.setUint16(0, Math.floor(ts / 2 ** 32));
  view.setUint32(2, ts >>> 0);
  // byte 6 高 4 位置 version=7；byte 8 高 2 位置 variant=10。
  view.setUint8(6, (view.getUint8(6) & 0x0f) | 0x70);
  view.setUint8(8, (view.getUint8(8) & 0x3f) | 0x80);

  let hex = "";
  for (let i = 0; i < 16; i += 1) {
    hex += view.getUint8(i).toString(16).padStart(2, "0");
  }
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
