/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：仅为当轮已准入的写作服务核对两次登记，并按产品移除计划逐台回读。
 */
import { hostname } from "node:os";
import { isDeepStrictEqual } from "node:util";
import { CLI_CONFIG, CLI_SOCKET, MachineNameSchema, type SshDevice } from "@narrative-maestro/shared";
import { pairingSocket } from "../../packages/core/src/pairing/channel.ts";
import { enrollmentFrame, localHosts, sharedEntries } from "../../packages/core/src/pairing/endpoint.ts";
import { deviceRegistry, deviceRequest, enrollment } from "../../packages/core/src/services/cli-device.ts";
import { checkedBytes, inspect } from "../native/files.ts";
import { digest } from "../native/package.ts";
import { issueAnswer, priorAnswer, saveEnrollment } from "../remote/approve.ts";
import { deviceStatus, installation, type Installation } from "../remote/installation.ts";
import { clear, removalPlan } from "../remote/remove.ts";
import { authorizedKey, keysFile } from "../remote/restrictions.ts";
import { owner, rootText } from "../remote/system.ts";
import { writerAddress, writerInstance } from "./dedicated.ts";
import { guard } from "./lab.ts";
import { idleInventory } from "./managed-linux-inspect.ts";
import { writerPlan, type WriterInventory } from "./managed-writer-capacity.ts";
import { checkWriterSpace, measuredWriterCapacity } from "./managed-writer-space.ts";
import { historyRoot } from "./managed-writer-volume.ts";
import { parseHistory, referenceHash } from "./removal-history.ts";

// 归档仍归准备账号，管理器只读并校验。应用、普通执行器和远端不可指定路径。
export function serviceHistory() {
  const root = historyRoot;
  owner("/home/lyty", true, 1000);
  owner(root, true, 1000, undefined, 0o700);
  const path = root + "/disabled-devices.json";
  if (!inspect(path)) return undefined;
  const before = owner(path, false, 1000, undefined, 0o600);
  const raw = checkedBytes(path, 2 * 1024 * 1024);
  const after = owner(path, false, 1000, undefined, 0o600);
  guard(before.dev === after.dev && before.ino === after.ino && before.ctimeMs === after.ctimeMs);
  return parseHistory(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw), writerInstance);
}

export interface LocalCheck {
  readonly signal: AbortSignal;
  readonly check: () => void;
}
export function idleActivity(gate: string, initial?: string) {
  // 无当前轮次时，必须有实际的空登记、空公钥、无活动 API 与已匹配的禁用归档，
  // 才能证明没有待核对项。此处不要求下一轮有容量，不能挡住最后一轮的回收。
  guard(!inspect(CLI_SOCKET) && !inspect(pairingSocket));
  const { registry, login } = installation(gate);
  const history = serviceHistory();
  guard(registry.devices.length === 0 && rootText(keysFile, login.gid, 0o640) === "");
  guard(referenceHash(registry.removed ?? []) === referenceHash(history?.rows ?? []));
  if (initial !== undefined) {
    guard(initial === idleInventory({ registry, keys: "", history }, false).checkpoint);
  }
  guard(!inspect(CLI_SOCKET) && !inspect(pairingSocket));
  return { history, pending: [], disabled: [], expired: 0 };
}

interface Current {
  readonly site: Installation;
  readonly keys: string;
}

// 只在登记锁内等本机待核对期间存在，供同一服务核实原号停机。不得持久化。
export interface PendingRegistration {
  readonly run: string;
  readonly verify: (installed: Installation) => void;
}

function active(fence: LocalCheck) {
  fence.signal.throwIfAborted();
  fence.check();
  fence.signal.throwIfAborted();
}

// 信任现场由已核准的固定服务传入。不得从普通执行器上报的设备列表推断可操作的目标。
export async function verifiedRegistry(
  pins: { readonly gate: string; readonly hostKey: string },
  run: string,
  launching: LocalCheck & { readonly checkPending: () => void }
) {
  function read(): Current {
    const site = installation(pins.gate);
    guard(site.service.uid === 1001 && site.service.gid === 1001 && site.service.name === "nm-lab-writer");
    guard(digest(site.listener.hostKey) === pins.hostKey);
    return { site, keys: rootText(keysFile, site.login.gid, 0o640) };
  }
  active(launching);
  let current = read();
  const start: WriterInventory = {
    registry: current.site.registry,
    keys: current.keys,
    history: serviceHistory()
  };
  measuredWriterCapacity(start, run);
  function unchanged() {
    guard(isDeepStrictEqual(read(), current));
    guard(isDeepStrictEqual(serviceHistory(), start.history));
  }
  async function online(fence: LocalCheck) {
    active(fence);
    unchanged();
    const checked = await deviceStatus(current.site);
    guard(checked && !checked.disabled.length && !checked.pending.length);
    unchanged();
    active(fence);
    return checked;
  }

  let status: Awaited<ReturnType<typeof deviceStatus>> = await online(launching);
  let frozen: readonly SshDevice[] | undefined;
  let installing: PendingRegistration | undefined;
  let occupied = false;
  let failed = false;
  async function attempt<T>(operation: () => Promise<T>) {
    guard(!occupied && !failed);
    occupied = true;
    try {
      return await operation();
    } catch (error) {
      failed = true;
      throw error;
    } finally {
      installing = undefined;
      occupied = false;
    }
  }

  return {
    uid: current.site.service.uid,
    pendingRegistration: () => installing,
    // 只承接原站真实开窗后的设备帧。在线状态、新增设备、容量、普通站点和受管
    // 生命周期均须匹配。复用产品互斥登记及其待核对保证，不运行自动移除定时器。
    accept(frame: unknown, signal: AbortSignal) {
      return attempt(async () => {
        const { request: raw, host } = enrollmentFrame.parse(frame);
        const { site, keys } = current;
        guard(!frozen && site.registry.devices.length < 2);
        guard(host === writerAddress && localHosts().includes(host));
        const request = deviceRequest(raw);
        guard(sharedEntries(request.data) && !priorAnswer(site.registry, request));
        const fence = { signal: AbortSignal.any([signal, launching.signal]), check: launching.check };
        await online(fence);
        const answer = issueAnswer(site, request, host, MachineNameSchema.parse(hostname()));
        active(fence);
        status = undefined;
        const admission = site.registry.devices.length;
        const expectedKeys = keys + authorizedKey(request.data.ssh_public_key);
        let approved:
          | {
              data: string;
              registry: Installation["registry"];
              plan: ReturnType<typeof writerPlan>;
              next: "keys" | "publish" | "installed" | "done";
            }
          | undefined;
        // 从锁内真正待写的字节复算，本次答复必须已经包含在内。等待 API 核对期间
        // 新登记尚无公钥，不能按空闲安装重读，但仍需复查取消、归档和剩余空间。
        await saveEnrollment(site, request, answer, pins.gate, fence.signal, (write) => {
          guard(write.keys === expectedKeys && isDeepStrictEqual(serviceHistory(), start.history));
          if (write.part === "registry") {
            guard(!approved);
            const proposed = deviceRegistry(write.data);
            const incoming = proposed.devices.at(-1);
            guard(
              incoming &&
                isDeepStrictEqual(proposed, {
                  ...site.registry,
                  devices: [...site.registry.devices, incoming]
                })
            );
            const linked = enrollment(incoming);
            guard(linked?.request.raw === raw && linked.answer.raw === answer.raw);
            const plan = writerPlan(
              start,
              run,
              proposed.devices,
              admission === 0 ? write.previous : undefined
            );
            const size = plan.admissions[admission];
            guard(
              size?.registry === Buffer.byteLength(write.data) && size.keys === Buffer.byteLength(write.keys)
            );
            approved = { data: write.data, registry: proposed, plan, next: "keys" };
          } else {
            guard(approved?.data === write.data && approved.next === write.part);
          }
          if (write.part === "registry" || write.part === "keys") {
            checkWriterSpace(approved.plan, {
              admission,
              part: write.part,
              previous: Buffer.byteLength(write.previous)
            });
          }
          if (write.part === "registry") {
            active(fence);
            const { data, registry } = approved;
            const device = registry.devices.at(-1);
            guard(device);
            // 除本次新增的唯一缺钥，仍须匹配原账号、监听端、锁内登记原件和原公钥。
            const expected = { ...site, registry, missing: [device.deviceId.toLowerCase()] };
            const token: PendingRegistration = {
              run,
              verify(installed) {
                guard(installing === token && isDeepStrictEqual(installed, expected));
                guard(rootText(CLI_CONFIG, site.service.gid, 0o640) === data);
                guard(rootText(keysFile, site.login.gid, 0o640) === keys);
              }
            };
            installing = token;
          } else if (write.part === "installed") {
            installing = undefined;
            active(fence);
            approved.next = "done";
          } else {
            launching.checkPending();
            approved.next = write.part === "keys" ? "publish" : "installed";
          }
          return true;
        });
        const actual = read();
        guard(approved?.next === "done" && actual.keys === expectedKeys);
        guard(isDeepStrictEqual(actual.site, { ...site, registry: approved.registry }));
        current = actual;
        unchanged();
        active(fence);
        return { answer: answer.raw };
      });
    },

    // 仅在登记监听已关闭、双端执行器已停止后冻结。运行和退役使用不同许可。
    freeze(retiring: LocalCheck) {
      return attempt(async () => {
        guard(!frozen && current.site.registry.devices.length === 2);
        status = await online(retiring);
        frozen = current.site.registry.devices;
      });
    },
    activity: () => {
      guard(!failed && frozen && !occupied && status);
      guard(isDeepStrictEqual(read(), current));
      return { ...status, expired: 0, history: serviceHistory() };
    },
    // retireWriter 已持产品互斥锁、核实了双方停止凭证和本轮登记。
    // 本层只接受当前本机顺序中的第一台，不提供任意选择或自主补删。
    remove: (id: string, retiring: LocalCheck) => {
      return attempt(async () => {
        const { site, keys } = current;
        const first: SshDevice | undefined = site.registry.devices[0];
        guard(frozen && first !== undefined);
        guard(id === first.deviceId);
        const plan = removalPlan(site.registry, id, keys);
        guard(!plan.missing.length);
        await online(retiring);
        const removal = frozen.length - site.registry.devices.length;
        const projection = writerPlan(start, run, frozen);
        const size = projection.removals[removal];
        guard(
          size?.registry === Buffer.byteLength(plan.data) && size.keys === Buffer.byteLength(plan.remaining)
        );
        checkWriterSpace(projection, { removal });
        active(retiring);
        status = undefined;
        await clear(site, id, pins.gate, retiring.signal);
        current = { site: { ...site, registry: plan.after }, keys: plan.remaining };
        status = await online(retiring);
      });
    }
  };
}
