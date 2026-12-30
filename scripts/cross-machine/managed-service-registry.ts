/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：仅为当轮已准入的写作服务核对两次登记，并按产品移除计划逐台回读。
 */
import { hostname } from "node:os";
import { isDeepStrictEqual } from "node:util";
import { CLI_SOCKET, MachineNameSchema, type SshDevice } from "@narrative-maestro/shared";
import { pairingSocket } from "../../packages/core/src/pairing/channel.ts";
import { enrollmentFrame, localHosts, sharedEntries } from "../../packages/core/src/pairing/endpoint.ts";
import { deviceRequest, enrollment } from "../../packages/core/src/services/cli-device.ts";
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
import { writerCapacity, type WriterInventory } from "./managed-writer-capacity.ts";
import { parseHistory, referenceHash } from "./removal-history.ts";

// 归档仍归准备账号，管理器只读并校验。应用、普通执行器和远端不可指定路径。
export function serviceHistory() {
  const root = "/home/lyty/nm348-lab";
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

function active(fence: LocalCheck) {
  fence.signal.throwIfAborted();
  fence.check();
  fence.signal.throwIfAborted();
}

// 信任现场由已核准的固定服务传入。不得从普通执行器上报的设备列表推断可操作的目标。
export async function verifiedRegistry(
  pins: { readonly gate: string; readonly hostKey: string },
  run: string,
  launching: LocalCheck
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
  writerCapacity(start, run);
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
  let frozen = false;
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
      occupied = false;
    }
  }

  return {
    uid: current.site.service.uid,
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
        // writerCapacity 在建库前按两个完整登记预留，在两次写入前均再次预演。
        writerCapacity(start, run, site.registry.devices);
        active(fence);
        status = undefined;
        await saveEnrollment(site, request, answer, pins.gate, fence.signal);
        const actual = read();
        const next = actual.site.registry.devices;
        const added = next.at(-1);
        guard(added && next.length === site.registry.devices.length + 1);
        const linked = enrollment(added);
        guard(linked?.request.raw === raw && linked.answer.raw === answer.raw);
        const devices = [...site.registry.devices, added];
        guard(isDeepStrictEqual(actual.site, { ...site, registry: { ...site.registry, devices } }));
        guard(actual.keys === keys + authorizedKey(request.data.ssh_public_key));
        writerCapacity(start, run, devices);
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
        frozen = true;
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
        active(retiring);
        status = undefined;
        await clear(site, id, pins.gate, retiring.signal);
        current = { site: { ...site, registry: plan.after }, keys: plan.remaining };
        status = await online(retiring);
      });
    }
  };
}
