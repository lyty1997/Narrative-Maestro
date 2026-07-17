/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证共享标识符 schema的共享 schema、序列化与输入边界。
 */

/**
 * createUuidV7 单测：格式合规（过 UuidSchema）、version=7、variant 合规、唯一性、时间有序。
 */
import { describe, expect, it } from "vitest";

import { UuidSchema, createUuidV7 } from "@narrative-maestro/shared";

describe("createUuidV7", () => {
  it("输出过 UuidSchema 校验，且 version nibble = 7、variant ∈ {8,9,a,b}", () => {
    const id = createUuidV7();
    expect(() => UuidSchema.parse(id)).not.toThrow();
    // 形如 xxxxxxxx-xxxx-7xxx-Vxxx-xxxxxxxxxxxx：第 15 字符（version）= 7，第 20 字符（variant）∈ 8/9/a/b。
    expect(id[14]).toBe("7");
    expect(["8", "9", "a", "b"]).toContain(id[19]);
  });

  it("大量生成无重复", () => {
    const set = new Set<string>();
    for (let i = 0; i < 5000; i += 1) {
      set.add(createUuidV7());
    }
    expect(set.size).toBe(5000);
  });

  it("时间前缀单调不减（同毫秒内靠随机，跨毫秒严格递增）", () => {
    const a = createUuidV7();
    const b = createUuidV7();
    // 前 48 位时间戳相同或 b 更大 → 字典序 b >= a 的前 13 字符（含一个连字符）。
    expect(b.slice(0, 13) >= a.slice(0, 13)).toBe(true);
  });
});
