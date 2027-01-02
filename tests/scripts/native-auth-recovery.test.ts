/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：隔离验证已有写作机时换机激活丢回执，原目标核验与重试原申请分别处理。
 */
import { it, expect, vi } from "vitest";
import type * as ClientFiles from "../../scripts/native/files.ts";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { authenticate, hasPendingAnswer } from "../../scripts/native/auth.ts";
import type { Registration } from "../../scripts/native/package.ts";
import { activate, verifyConnection } from "../../scripts/native/wizard.ts";
import { dial } from "../../packages/core/src/pairing/channel.ts";

const prompt = vi.hoisted(() => ({ question: vi.fn<() => Promise<string>>(), close: vi.fn() }));
vi.mock("node:readline/promises", () => ({ createInterface: () => prompt }));
vi.mock("../../scripts/native/files.ts", async (load) => ({
  ...(await load<typeof ClientFiles>()),
  requireCurrent: vi.fn()
}));
vi.mock("../../scripts/native/shared-device.ts", () => ({ sharedDevice: () => true }));
vi.mock("../../scripts/native/wizard.ts", () => ({ activate: vi.fn(), verifyConnection: vi.fn() }));
vi.mock("../../scripts/native/device-request.ts", () => ({
  matchAnswer: (_row: unknown, raw: Buffer) => ({
    installed: false,
    target: { name: raw.toString(), host: "192.0.2.2" }
  })
}));
vi.mock("../../packages/core/src/pairing/channel.ts", () => ({
  dial: vi.fn().mockResolvedValue({ data: { host: "192.0.2.2" }, raw: "B" })
}));
vi.mock("../../packages/core/src/pairing/protocol.ts", () => ({ normalizeCode: () => "" }));

it.each(["确认", "取消", "换件"])("换机激活中断后核验旧目标不能代替原申请 %s", async (choice) => {
  vi.clearAllMocks();
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "nm-recover-")));
  const row = {
    entry: { entry_id: "test", target: { kind: "ssh", name: "A" } },
    path: join(root, "v1", "app")
  } as Registration;
  const pending = join(root, "pending-auth-test.json");
  const signal = new AbortController().signal;
  const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
  const info = vi.spyOn(console, "log").mockImplementation(() => undefined);
  try {
    vi.mocked(activate).mockRejectedValueOnce(Error("lost")).mockResolvedValue(undefined);
    const login = await authenticate(row, signal, true, {
      address: { host: "192.0.2.2", port: 43627 },
      readCode: () => Promise.resolve("")
    });
    expect(login).toBe(1);
    expect(hasPendingAnswer(row)).toBe(true);
    expect(errors).toHaveBeenCalledWith(expect.stringContaining("remote add 核实原申请"));
    expect(await authenticate(row, signal)).toBe(0);
    expect(info).toHaveBeenCalledWith(expect.stringContaining("另有待核实"));
    expect(verifyConnection).toHaveBeenCalledOnce();
    expect(activate).toHaveBeenCalledOnce();
    prompt.question.mockImplementationOnce(() => {
      if (choice === "换件") writeFileSync(pending, "C");
      return Promise.resolve(choice === "取消" ? "" : "1");
    });
    const result = await authenticate(row, signal, true);
    expect(prompt.close).toHaveBeenCalledOnce();
    expect(dial).toHaveBeenCalledOnce();
    expect(result === 0).toBe(choice === "确认");
    expect(activate).toHaveBeenCalledTimes(choice === "确认" ? 2 : 1);
    expect(hasPendingAnswer(row)).toBe(choice !== "确认");
    if (choice === "确认") expect(vi.mocked(activate).mock.calls.at(-1)?.[1].target.name).toBe("B");
    else expect(readFileSync(pending, "utf8")).toBe(choice === "换件" ? "C" : "B");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
