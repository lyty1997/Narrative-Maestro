/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：按账号交错执行原站发码与 Windows 首登，关闭临时配置后核定双租户归属和只读隔离。
 */
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { type Inventory, type Owner, type Check, type Journal, type Slot, guard, runMatrix } from "./lab.ts";
import { type Author } from "./pages.ts";
import { install, pair } from "./desktop.ts";
import { enrollment, permission } from "./workbench.ts";
import type { Device } from "./client.ts";
import { actors, type Actor, type Dataset, codes, verifyDataset } from "./fixture.ts";

export { actors, type Actor, dataset, type Dataset, codes, sample, verifyDataset } from "./fixture.ts";

export const counts = z.strictObject({
  versions: z.int().nonnegative(),
  contributions: z.int().nonnegative(),
  events: z.int().nonnegative(),
  tasks: z.int().nonnegative(),
  decisions: z.int().nonnegative(),
  usage: z.int().nonnegative()
});
export interface Member extends Author {
  account: string;
  tenant: string;
}
export interface Worker {
  start: (check: Check) => Promise<string>;
  verify: (
    check: Check,
    others: string[],
    assertUnchanged: (action: () => Promise<void>) => Promise<void>
  ) => Promise<void>;
}
export interface Lab extends Slot {
  // 每项由专用测试平台在对应来宾身份中提供，身份切换不能只改进程环境变量。
  fixtures: (o: Owner) => Promise<unknown>;
  worker: (o: Owner, k: Actor, user: Member) => Worker;
  issue: (o: Owner, k: Actor) => Promise<unknown>;
  finish: (o: Owner, k: Actor) => Promise<void>;
  restart: (o: Owner) => Promise<void>;
  bindings: (o: Owner) => Promise<unknown>;
  observe: (o: Owner, k: Actor) => Promise<unknown>;
}
export function verifyBindings(o: Owner, data: Dataset, devices: Record<Actor, string>, observed: unknown) {
  guard(devices.a !== devices.b);
  const row = z.strictObject({
    account: z.uuid(),
    tenant: z.uuid(),
    device: z.uuid(),
    projects: z.array(z.uuid())
  });
  const actual = z
    .strictObject({ run: z.literal(o.run), a: row, b: row, admin: z.literal(false), devices: z.literal(2) })
    .parse(observed);
  for (const k of actors) {
    const user = data[k];
    guard(
      actual[k].account === user.account &&
        actual[k].tenant === user.tenant &&
        actual[k].device === devices[k]
    );
    const projects = k === "a" ? [user.book.project, data.second.project] : [user.book.project];
    guard(isDeepStrictEqual([...actual[k].projects].sort(), projects.sort()));
  }
}
// 一个 Windows 交互身份一个实例。密码不出该进程，控制端只取得设备编号。
export function windowsWorker(
  lab: Pick<Lab, "issue" | "finish">,
  o: Owner,
  k: Actor,
  user: Member,
  pinned: Inventory
): Worker {
  const vm = k === "a" ? pinned : { ...pinned, windows: pinned.windowsB, windowsB: pinned.windows };
  let access: { device: Device; reopen: Awaited<ReturnType<typeof enrollment>> } | undefined;
  return {
    async start(check) {
      guard(!access);
      let entry = "";
      await check("install", async () => {
        entry = await install(vm, o);
      });
      try {
        let input: z.infer<typeof codes> | undefined;
        await check("origin", async () => {
          input = codes.parse(await lab.issue(o, k));
        });
        const valid = codes.parse(input);
        let device: Device | undefined;
        await check("pair", async () => {
          device = await pair(vm, o, entry, valid.pairing, k === "b");
        });
        guard(device);
        const reopen = await enrollment(check, device, user, valid);
        access = { device, reopen };
        return device.device;
      } finally {
        await lab.finish(o, k);
      }
    },
    async verify(check, others, assertUnchanged) {
      const current = access;
      access = undefined;
      guard(current);
      await permission(check, current.device, user, current.reopen, others, assertUnchanged);
    }
  };
}
export async function unchanged(lab: Pick<Lab, "observe">, o: Owner, k: Actor, action: () => Promise<void>) {
  const before = counts.parse(await lab.observe(o, k));
  try {
    await action();
  } finally {
    const after = counts.parse(await lab.observe(o, k));
    guard(isDeepStrictEqual(before, after));
  }
}
// 调度器退出成功仍不足以证明来宾执行了每一步。按账号、阶段核对严格顺序。
export async function requiredSteps<T>(
  check: Check,
  expected: readonly string[],
  execute: (step: Check) => Promise<T>
) {
  let index = 0;
  const result = await execute(async (name, fn) => {
    guard(expected[index] === name);
    await check(name, fn);
    index++;
  });
  guard(index === expected.length);
  return result;
}
export async function runReadOnly(pinned: Inventory, platform: Lab, write: Journal) {
  await runMatrix(pinned, platform, write, async (o, check) => {
    let fixtures: unknown;
    await check("fixtures", async () => {
      fixtures = verifyDataset(o, await platform.fixtures(o));
    });
    const data = verifyDataset(o, fixtures);
    const workers = { a: platform.worker(o, "a", data.a), b: platform.worker(o, "b", data.b) };
    const start = (k: Actor) =>
      requiredSteps(check, ["install", "origin", "pair", "empty", "password"], (c) => workers[k].start(c));
    const a = z.uuid().parse(await start("a"));
    const b = z.uuid().parse(await start("b"));
    await check("restart", () => platform.restart(o));
    const binding = () =>
      platform.bindings(o).then((rows) => {
        verifyBindings(o, data, { a, b }, rows);
      });
    await check("bindings", binding);
    for (const k of actors) {
      const others =
        k === "a" ? [data.second.project, data.b.book.project] : [data.a.book.project, data.second.project];
      let observed = 0;
      await requiredSteps(check, ["empty", "grant", "grant", "reopen", "isolation"], (c) =>
        workers[k].verify(c, others, async (action) => {
          guard(observed === 0);
          await unchanged(platform, o, k, action);
          observed++;
        })
      );
      guard(observed === 1);
    }
    await check("bindings", binding);
  });
}
