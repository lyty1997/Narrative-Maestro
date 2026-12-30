/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：本机审批与受管进程独立复核，拒绝缓存过期、丢失字段和错误调用身份。
 */
import { expect, test } from "vitest";
import { checkLoadedUnit, requireFixedImage } from "../../scripts/cross-machine/managed-service-unit.ts";

const invocation = "ab".repeat(16);
const service = { mode: "system", invocation, pid: 2319 } as const;
const approval = { mode: "approval" } as const;
const active = [
  "LoadState=loaded",
  "ActiveState=active",
  "SubState=running",
  "FragmentPath=/etc/systemd/system/nm348-writer.service",
  "DropInPaths=",
  "NeedDaemonReload=no",
  "MainPID=2319",
  "InvocationID=" + invocation,
  "UnitFileState=enabled"
].join("\n");
const inactive = active
  .replace("=active", "=inactive")
  .replace("=running", "=dead")
  .replace("=2319", "=0")
  .replace(invocation, "")
  .replace("=enabled", "=disabled");

test("本机核准限于未启用且未运行的固定单元，启动只认本次实例", () => {
  expect(() => {
    checkLoadedUnit(active, service);
    checkLoadedUnit(inactive, approval);
  }).not.toThrow();
  expect(() => {
    checkLoadedUnit(active, approval);
  }).toThrow();
  expect(() => {
    checkLoadedUnit(inactive, service);
  }).toThrow();
  expect(() => {
    checkLoadedUnit(inactive.replace("=disabled", "=enabled"), approval);
  }).toThrow();
  expect(() => {
    checkLoadedUnit(active, { ...service, pid: 2318 });
  }).toThrow();
  expect(() => {
    checkLoadedUnit(active, { ...service, invocation: "de".repeat(16) });
  }).toThrow();
});
test.each([
  "NeedDaemonReload=yes",
  "DropInPaths=/tmp/custom.conf",
  "FragmentPath=/run/test.service",
  "MainPID=0",
  "LoadState=masked",
  "UnitFileState=enabled-runtime",
  "ActiveState=failed",
  "SubState=dead",
  "InvocationID="
])("系统单元现场异常 %s 停止", (bad) => {
  const key = bad.slice(0, bad.indexOf("=") + 1);
  const lines = active.split("\n");
  const change = lines.map((line) => (line.startsWith(key) ? bad : line));
  expect(() => {
    checkLoadedUnit(change.join("\n"), service);
  }).toThrow();
  expect(() => {
    checkLoadedUnit(lines.filter((line) => !line.startsWith(key)).join("\n"), service);
  }).toThrow();
  expect(() => {
    checkLoadedUnit(active + "\n" + bad, service);
  }).toThrow();
});
test("开发副本或普通进程不能启动本机管理服务或代替控制台核准", () => {
  expect(() => requireFixedImage("system")).toThrow();
  expect(() => requireFixedImage("console")).toThrow();
});
