/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：约束专用驱动的首配地址、身份、一次性输入和取消路径，禁止读管道或覆盖原设备。
 */
import { it, expect, vi } from "vitest";
import { firstPairDialog, firstBackgroundPair } from "../../scripts/cross-machine/desktop-background.ts";
import { writerAddress } from "../../scripts/cross-machine/dedicated.ts";
import { authenticate, hasPendingAnswer } from "../../scripts/native/auth.ts";
import type { Registration } from "../../scripts/native/package.ts";

vi.mock("../../scripts/native/auth.ts", () => ({ authenticate: vi.fn(), hasPendingAnswer: vi.fn() }));
const signal = new AbortController().signal;
const mock = vi.mocked(authenticate);
const row = { entry: { target: null } } as Registration;
const code = "TEST-ABCD";

it("驱动只给同一轮本机配对函数一次输入，拒绝重复和其他地址", async () => {
  const dialog = firstPairDialog(writerAddress, code);
  expect(dialog.address).toEqual({ host: writerAddress, port: 43627 });
  expect(JSON.stringify(dialog)).not.toContain(code);
  await expect(dialog.readCode(signal)).resolves.toBe(code);
  expect(() => dialog.readCode(signal)).toThrow();
  for (const host of ["192.168.0.162", "127.0.0.1", "", writerAddress + ":43627"])
    expect(() => firstPairDialog(host, code)).toThrow();
  for (const text of [code + "\n", "TEST", "TEST-0000"])
    expect(() => firstPairDialog(writerAddress, text)).toThrow();
});
it("取消后同一个输入已失效，不用于补发", () => {
  const dialog = firstPairDialog(writerAddress, code);
  expect(() => dialog.readCode(AbortSignal.abort())).toThrow();
  expect(() => dialog.readCode(signal)).toThrow();
});
it("已有目标、待恢复答复及中断不调用第二次配对", async () => {
  mock.mockReset();
  vi.mocked(hasPendingAnswer).mockReturnValue(true);
  await expect(firstBackgroundPair(row, writerAddress, code, signal)).rejects.toThrow();
  vi.mocked(hasPendingAnswer).mockReturnValue(false);
  await expect(
    firstBackgroundPair({ entry: { target: { kind: "ssh" } } } as Registration, writerAddress, code, signal)
  ).rejects.toThrow();
  await expect(firstBackgroundPair(row, writerAddress, code, AbortSignal.abort())).rejects.toThrow();
  expect(mock).not.toHaveBeenCalled();
});
it("首配拒绝不会重试或进入交互读取", async () => {
  mock.mockReset().mockResolvedValueOnce(1);
  vi.mocked(hasPendingAnswer).mockReturnValue(false);
  await expect(firstBackgroundPair(row, writerAddress, code, signal)).rejects.toThrow();
  expect(mock).toHaveBeenCalledOnce();
  expect(mock.mock.calls[0]?.slice(0, 3)).toEqual([row, signal, false]);
  expect(mock.mock.calls[0]?.[3]).toMatchObject({ address: { host: writerAddress, port: 43627 } });
});
