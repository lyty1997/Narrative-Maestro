/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：锁定独立测试槽位，按运行号核对资源归属并生成不可携带业务输入的验收记录。
 */
import { randomBytes } from "node:crypto";
import { z } from "zod";
import { versionNumber } from "../native/package.ts";

const id = z.string().regex(/^[a-f0-9]{24}$/u);
const hash = z.string().regex(/^[a-f0-9]{64}$/u);
export const builds = ["windows", "linux"] as const;
const build = z.enum(builds);
const machine = z.strictObject({ instance: z.uuid(), user: z.string().regex(/^nm-lab-[a-z0-9]{1,12}$/u) });
export const inventory = z
  .strictObject({
    slot: id,
    windows: machine,
    windowsB: machine,
    linux: machine,
    version: versionNumber,
    packages: z.strictObject({ windows: hash, linux: hash }),
    writer: z.ipv4().refine((s) => /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/u.test(s)),
    hostKey: hash
  })
  .refine(
    (i) =>
      i.windows.instance !== i.linux.instance &&
      i.windowsB.instance !== i.linux.instance &&
      i.windows.user !== i.windowsB.user &&
      i.packages.windows !== i.packages.linux
  );
export type Inventory = z.infer<typeof inventory>;
export const owner = z.strictObject({
  slot: id,
  run: id,
  build,
  round: z.union([z.literal(1), z.literal(2)]),
  version: versionNumber,
  sha256: hash
});
export type Owner = z.infer<typeof owner>;
export function allocate(expected: Inventory, source: Owner["build"], round: Owner["round"]): Owner {
  const lab = inventory.parse(expected);
  return owner.parse({
    slot: lab.slot,
    run: randomBytes(12).toString("hex"),
    build: source,
    round,
    version: lab.version,
    sha256: lab.packages[source]
  });
}
export function resources(run: string) {
  id.parse(run);
  return {
    database: "nm_test_" + run,
    appRole: "nm_test_app_" + run,
    systemRole: "nm_test_sys_" + run,
    org: "nmtest" + run,
    root: "/var/lib/nm-lab/runs/" + run,
    cache: "nm_test_" + run
  };
}
export function guard(ok: unknown): asserts ok {
  if (!ok) throw Error("隔离测试断言未满足");
}
type ClockSample = Readonly<{ sent: number; remote: number; received: number }>;

// cryptography 只接受 1950 年及以后的证书日期，Windows 证书的年份不能超过 9999。
// 为双方相同的签发窗口各留出一分钟和一小时，避免在安装后才发现日期无法表示。
const signedTime = z
  .int()
  .min(Date.UTC(1950, 0, 1) + 60000)
  .max(Date.UTC(10000, 0, 1) - 3600001);
export function verifierTime(raw: string): number {
  guard(/^-?[0-9]{1,15}$/u.test(raw) && String(Number(raw)) === raw);
  return signedTime.parse(Number(raw));
}

// 只检查样本完整性。sent / received 为本地单调计时，remote 为对方 UTC 毫秒。
// 证书的验证端才决定有效期，绝不把来宾墙钟与控制端比较。
export function verifyClocks(writer: ClockSample, client: ClockSample): void {
  for (const { sent, remote, received } of [writer, client]) {
    guard([sent, received].every(Number.isSafeInteger) && sent >= 0 && sent <= received);
    signedTime.parse(remote);
  }
}

// 最多等五秒处理采样后的瞬时回拨。更大的跳变要求重新签发，不放宽证书校验。
export function activationDelay(from: number, until: number, clientTime: number): number {
  guard([from, until, clientTime].every(Number.isSafeInteger) && from < until && clientTime < until);
  const wait = Math.max(0, from - clientTime);
  guard(wait <= 5000);
  return wait;
}
function match<T>(schema: z.ZodType<T>, expected: T, actual: unknown) {
  const result = schema.safeParse(actual);
  guard(result.success && JSON.stringify(result.data) === JSON.stringify(schema.parse(expected)));
}
// 预登记清单来自控制端。实测值分别由两端独立取得，禁止用请求值回填。
export function verifySlot(expected: Inventory, observed: unknown) {
  const info = z
    .strictObject({
      identity: inventory,
      desktop: z.literal(true),
      registrar: z.literal(true),
      devices: z.literal(0),
      leases: z.literal(0),
      providers: z.tuple([z.literal("mock")]),
      clock: signedTime,
      budget: z.literal(0)
    })
    .safeParse(observed);
  guard(info.success);
  match(inventory, expected, info.data.identity);
}
export function verifyLease(expected: Owner, active: unknown) {
  const check = z.strictObject({
    owner,
    resources: z.strictObject({
      database: z.string(),
      appRole: z.string(),
      systemRole: z.string(),
      org: z.string(),
      root: z.string(),
      cache: z.string()
    }),
    restricted: z.literal(true),
    isolated: z.literal(true),
    providers: z.tuple([z.literal("mock")]),
    budget: z.literal(0)
  });
  match(
    check,
    {
      owner: expected,
      resources: resources(expected.run),
      restricted: true,
      isolated: true,
      providers: ["mock"],
      budget: 0
    },
    active
  );
}
const step = z.enum([
  "check",
  "reserve",
  "verify",
  "fixtures",
  "restart",
  "bindings",
  "scenario",
  "origin",
  "install",
  "pair",
  "password",
  "empty",
  "grant",
  "reopen",
  "isolation",
  "cleanup"
]);
export type Step = z.infer<typeof step>;
export type Result = "passed" | "blocked" | "failed";
export class Blocked extends Error {}
export interface Event {
  owner: Owner;
  step: Step;
  result: Result | "started";
  at: string;
}
export const record = z.strictObject({
  owner,
  step,
  result: z.enum(["started", "passed", "blocked", "failed"]),
  at: z.iso.datetime()
});
export type Journal = (event: Event) => void;
export interface Slot {
  inspect: () => Promise<unknown>;
  reserve: (lease: Owner) => Promise<void>;
  current: () => Promise<unknown>;
  release: (lease: Owner) => Promise<void>;
}
export type Check = (name: Step, fn: () => Promise<void>) => Promise<void>;
// 回收仅接受本轮标识。失败/超时后先查所有权，禁止无条件清库或重新领用。
export async function recover(lab: Inventory, lease: Owner, slot: Slot) {
  const pinned = inventory.parse(lab);
  const request = owner.parse(lease);
  guard(
    pinned.slot === request.slot &&
      pinned.version === request.version &&
      pinned.packages[request.build] === request.sha256
  );
  verifyLease(request, await slot.current());
  await slot.release(request);
  verifySlot(pinned, await slot.inspect());
}
export async function runMatrix(
  lab: Inventory,
  slot: Slot,
  write: Journal,
  scenario: (o: Owner, check: Check) => Promise<void>
) {
  const pinned = inventory.parse(lab);
  for (const round of [1, 2] as const)
    for (const source of builds) {
      const lease = Object.freeze(allocate(pinned, source, round));
      const log = (s: Step, result: Event["result"]) => {
        write(record.parse({ owner: lease, step: s, result, at: new Date().toISOString() }));
      };
      const check: Check = async (name, action) => {
        log(name, "started");
        try {
          await action();
        } catch (error) {
          log(name, error instanceof Blocked ? "blocked" : "failed");
          throw error instanceof Blocked ? new Blocked() : Error("隔离测试步骤失败");
        }
        log(name, "passed");
      };
      await check("check", async () => {
        verifySlot(pinned, await slot.inspect());
      });
      const reservation = { attempted: false };
      try {
        await check("reserve", async () => {
          reservation.attempted = true;
          await slot.reserve(lease);
        });
        await check("verify", async () => {
          verifyLease(lease, await slot.current());
        });
        await check("scenario", () => scenario(lease, check));
      } finally {
        if (reservation.attempted) {
          // 即使报告介质在申请后失效，也必须尝试核对并回收资源。
          try {
            log("cleanup", "started");
          } finally {
            try {
              await recover(pinned, lease, slot);
            } catch {
              log("cleanup", "failed");
              throw Error("隔离资源回收失败");
            }
            log("cleanup", "passed");
          }
        }
      }
    }
}
