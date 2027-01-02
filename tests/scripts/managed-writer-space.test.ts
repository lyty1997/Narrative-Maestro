/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：用逐步手算的临时替换峰值检验同卷、分卷、归档及回退空间。
 */
import { beforeEach, expect, it, vi } from "vitest";
import { checkArchiveSpace, checkWriterSpace } from "../../scripts/cross-machine/managed-writer-space.ts";
import { historyRoot, writerVolume } from "../../scripts/cross-machine/managed-writer-volume.ts";

vi.mock("../../scripts/cross-machine/managed-writer-volume.ts", { spy: true });
const chunk = 4096;
function plan() {
  // 每份文件向上取整。两次登记分别占 (2,1)、(4,2) 块，回退第二次最多 4+2+1。
  // 退役依次占 (3,1)、(2,0)。首台清完公钥后写登记的峰值为 4+1+3=8 块。
  return {
    previous: { registry: 31, keys: 0 },
    admissions: [
      { registry: chunk + 1, keys: 1 },
      { registry: 4 * chunk, keys: chunk + 1 }
    ],
    removals: [
      { registry: 2 * chunk + 1, keys: 1 },
      { registry: chunk + 1, keys: 0 }
    ],
    report: { sizes: { registry: 4 * chunk, keys: chunk + 1, rows: 2, archive: 6 * chunk + 1 }, warnings: [] }
  };
}
function disk(dev: bigint, available: bigint, freeNodes: bigint) {
  return { dev, bsize: BigInt(chunk), available, freeNodes };
}
const registry = "/etc/narrative-maestro";
function place(reg: ReturnType<typeof disk>, history: ReturnType<typeof disk>) {
  vi.mocked(writerVolume).mockImplementation((dir) => {
    if (dir === registry) return { ...reg };
    if (dir === historyRoot) return { ...history };
    throw new Error("unexpected volume");
  });
}
beforeEach(() => {
  vi.mocked(writerVolume).mockReset();
});

it("同卷合并最后两份原件与归档临时文件，取两次读数较小值，不重复扣已占空间", () => {
  // 最终两份占 2+0 块、两个节点，临时归档再占 7 块、一个节点。
  const reg = disk(1n, 9n, 3n);
  const history = disk(1n, 9n, 3n);
  place(reg, history);
  expect(() => {
    checkWriterSpace(plan());
  }).not.toThrow();
  for (const side of [reg, history]) {
    side.available--;
    expect(() => {
      checkWriterSpace(plan());
    }).toThrow();
    side.available++;
    side.freeNodes--;
    expect(() => {
      checkWriterSpace(plan());
    }).toThrow();
    side.freeNodes++;
  }
  history.bsize *= 2n;
  expect(() => {
    checkWriterSpace(plan());
  }).toThrow();
});

it("分卷分别保留移除写回与归档峰值，任一卷少一块或一个节点均拒绝", () => {
  const reg = disk(1n, 8n, 3n);
  const history = disk(2n, 7n, 1n);
  place(reg, history);
  expect(() => {
    checkWriterSpace(plan());
  }).not.toThrow();
  for (const side of [reg, history]) {
    side.available--;
    expect(() => {
      checkWriterSpace(plan());
    }).toThrow();
    side.available++;
    side.freeNodes--;
    expect(() => {
      checkWriterSpace(plan());
    }).toThrow();
    side.freeNodes++;
  }
  history.bsize = 2n * BigInt(chunk);
  history.available = 4n;
  expect(() => {
    checkWriterSpace(plan());
  }).not.toThrow();
  history.available--;
  expect(() => {
    checkWriterSpace(plan());
  }).toThrow();
});

it("已落盘文件不重复预留，最后的空公钥仍需节点，退役不为下一轮预留", () => {
  // 本次核实前的文件已占用，临时峰值为 3+0+2 块。
  const reg = disk(1n, 5n, 3n);
  place(reg, disk(2n, 7n, 1n));
  expect(() => {
    checkWriterSpace(plan(), { removal: 0 });
  }).not.toThrow();
  reg.available--;
  expect(() => {
    checkWriterSpace(plan(), { removal: 0 });
  }).toThrow();
  reg.available = 2n;
  reg.freeNodes = 2n;
  expect(() => {
    checkWriterSpace(plan(), { removal: 1 });
  }).not.toThrow();
  reg.freeNodes--;
  expect(() => {
    checkWriterSpace(plan(), { removal: 1 });
  }).toThrow();
  reg.available = 1n;
  reg.freeNodes++;
  expect(() => {
    checkWriterSpace(plan(), { removal: 1 });
  }).toThrow();
});

it("回退按登记原件实际字节预留，等待后仅保留尚未写入的版本", () => {
  const reg = disk(1n, 11n, 3n);
  place(reg, disk(2n, 7n, 1n));
  // 第二台回退旧公钥后仍有新登记 4 块、旧公钥 1 块和含空白的旧登记 6 块。
  const action = { admission: 1, previous: 6 * chunk } as const;
  expect(() => {
    checkWriterSpace(plan(), { ...action, part: "registry" });
  }).not.toThrow();
  reg.available--;
  expect(() => {
    checkWriterSpace(plan(), { ...action, part: "registry" });
  }).toThrow();
  reg.available = 7n;
  expect(() => {
    checkWriterSpace(plan(), { ...action, part: "keys" });
  }).not.toThrow();
  reg.available--;
  expect(() => {
    checkWriterSpace(plan(), { ...action, part: "keys" });
  }).toThrow();
});

it("归档前只复查准备端既定目录，实际记录使临时文件越界时拒绝", () => {
  const history = disk(2n, 1n, 1n);
  place(disk(1n, 0n, 0n), history);
  expect(() => {
    checkArchiveSpace([]);
  }).not.toThrow();
  const when = "2026-12-21T11:22:33.987654Z";
  const rows = Array.from({ length: 24 }, (_, i) => ({
    deviceId: "01957822-8456-7000-8000-" + String(i).padStart(12, "0"),
    fingerprint: "SHA256:" + String(i).padStart(42, "A") + "A",
    created: when,
    disabled: when
  }));
  expect(() => {
    checkArchiveSpace(rows);
  }).toThrow();
  expect(vi.mocked(writerVolume).mock.calls).toEqual([[historyRoot], [historyRoot]]);
  history.available++;
  expect(() => {
    checkArchiveSpace(rows);
  }).not.toThrow();
});
