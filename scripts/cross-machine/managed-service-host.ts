/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：把写作机本机管理、独占执行器与受限收件接到同一服务寿命。仅供固定程序静态装配。
 */
import { getAsset } from "node:sea";
import { pins } from "./batch-policy.ts";
import { parseLabRecord } from "./dedicated.ts";
import { guard } from "./lab.ts";
import { runWriterManager, withStoppedWriter, type WriterMaintenance } from "./managed-service.ts";
import { entryPins, inspectEntry } from "./managed-service-entry-binding.ts";
import { serveEntry } from "./managed-service-entry-listener.ts";
import { serviceHistory } from "./managed-service-registry.ts";
import { managedTasks } from "./managed-service-runner.ts";
import { servicePaths } from "./managed-service-unit.ts";
import { readSitePolicy } from "./managed-site-files.ts";
import { writerJournal } from "./managed-writer-journal.ts";

// 这两个输入只由固定程序编译时提供。传送端不能提供启动器、选择记录、归档或路径。
type Binding = Parameters<typeof inspectEntry>[0];
type Processes = Omit<Parameters<typeof managedTasks>[0], "selected" | "history">;

function assemble(binding: Binding, processes: Processes, consoleMode: boolean) {
  const site = parseLabRecord(new Uint8Array(getAsset("pins")), pins);
  const entry = entryPins.parse(binding);
  guard(
    entry.pins.gate === site.gate && entry.pins.node === site.node && entry.pins.hostKey === site.slot.hostKey
  );
  // 逐项绑定。缺一个适配就拒绝核准，也支持固定启动器以原型方法持有进程句柄。
  for (const key of ["open", "start", "idle", "stopped", "audit", "hold"] as const)
    guard(typeof processes[key] === "function");
  const tasks = managedTasks({
    open: processes.open.bind(processes),
    start: processes.start.bind(processes),
    idle: processes.idle.bind(processes),
    stopped: processes.stopped.bind(processes),
    audit: processes.audit.bind(processes),
    hold: processes.hold.bind(processes),
    history: serviceHistory,
    selected() {
      const { base } = servicePaths;
      return writerJournal(base, readSitePolicy(base)).selected();
    }
  });
  return { access: inspectEntry(entry, consoleMode ? "disabled" : "active"), tasks };
}

// 维护只在本机复核服务已停、传送被禁用、无任务或业务残留后选择原件。无远程路由。
export function withWriterMaintenance<T>(
  binding: Binding,
  processes: Processes,
  use: (site: WriterMaintenance) => Promise<T>
) {
  guard(process.stdin.isTTY);
  const { access, tasks } = assemble(binding, processes, true);
  return withStoppedWriter(
    access.binding,
    (expected) => {
      access.quiet(expected);
      return tasks.idle();
    },
    use
  );
}

export async function runWriterHost(binding: Binding, processes: Processes): Promise<void> {
  // STOP 只依赖管理器本身和本机控制台。传送件损坏或执行器缺失时仍可封住准入。
  const consoleMode = process.stdin.isTTY;
  let local: ReturnType<typeof assemble> | undefined;
  await runWriterManager({
    binding() {
      local ??= assemble(binding, processes, consoleMode);
      return local.access.binding();
    },
    get tasks() {
      guard(local && !consoleMode);
      return local.tasks;
    },
    serve(routes, signal, admission) {
      guard(local && !consoleMode);
      signal.throwIfAborted();
      // serveEntry 在服务持锁期间只创建一份 wireDispatch，所有连接都使用同一准入器。
      return serveEntry(routes, signal, local.access.scope, admission);
    }
  });
}
