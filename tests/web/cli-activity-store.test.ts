/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：以独立标签时钟覆盖同一事务内的先后顺序、隐私和断开边界。
 */

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createUuidV7 } from "@narrative-maestro/shared";
import { reserveActivity } from "../../apps/web/src/features/cli/activity-store.ts";
import { updateStamps } from "../../apps/web/src/features/cli/activity-cache.ts";
vi.mock("../../apps/web/src/features/cli/activity-cache.ts", () => ({ updateStamps: vi.fn() }));

const start = Date.UTC(2026, 11, 21, 2);
const epoch = createUuidV7(),
  book = createUuidV7(),
  id = createUuidV7();
const expiry = start + 3600000;
let storage: string | null = null;
const owner = new AbortController();
const make = (page = epoch, scope = book, grant = id) =>
  reserveActivity(page, scope, grant, owner.signal, () => {
    owner.signal.throwIfAborted();
  });

beforeEach(() => {
  vi.useFakeTimers({ now: start });
  storage = null;
  vi.mocked(updateStamps).mockImplementation((signal, decide) => {
    signal.throwIfAborted();
    return Promise.resolve(
      decide(storage === null ? undefined : JSON.parse(storage), (next) => {
        storage = JSON.stringify(next);
      })
    );
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.resetAllMocks();
});

it("标签时钟有毫秒级偏移，先拿到锁的发送仍能覆盖另一个标签的旧输入", async () => {
  const a = make(),
    b = make();
  expect((await a(start, expiry, start)).kind).toBe("send");
  vi.setSystemTime(start + 1000);
  expect((await b(start + 1000, expiry, start + 1000)).kind).toBe("wait");
  vi.setSystemTime(start + 33002);
  expect((await a(start + 1001, expiry, start + 30000)).kind).toBe("send");
  vi.setSystemTime(start + 32999);
  expect((await b(start + 1000, expiry, start + 30000)).kind).toBe("drop");
});

it("原登录、书与授权各自独立，持久部分没有原始标识和输入", async () => {
  for (const claim of [
    make(),
    make(createUuidV7()),
    make(epoch, "catalog"),
    make(epoch, book, createUuidV7())
  ]) {
    expect((await claim(start, expiry, start)).kind).toBe("send");
  }
  expect(storage).not.toBeNull();
  for (const value of [book, id, epoch, "catalog"]) expect(storage).not.toContain(value);
  vi.setSystemTime(start + 120000);
  expect((await make()(start + 120000, expiry, start + 120000)).kind).toBe("send");
  expect(storage?.match(/"at"/gu)).toHaveLength(1);
});
