/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：本机管理员确认只适用于停用的普通传送账号，不能启用入口、改其他账号或变更服务。
 */
import { isDeepStrictEqual } from "node:util";
import { inspect } from "../native/files.ts";
import { command, manual, suspended } from "../remote/system.ts";
import { guard } from "./lab.ts";
import {
  disabledTransfer,
  inspectTransferHost,
  stagedPublic,
  transferExpiry,
  transferLock,
  vacantTransfer
} from "./managed-service-transfer-inspect.ts";
import { transferHome, transferUser, type TransferPins } from "./managed-service-transfer-policy.ts";
import {
  exclusively,
  readTransfer,
  retireTransfer,
  sameTransfer,
  sealTransfer,
  type SealedTransfer
} from "./managed-service-transfer-store.ts";

type Progress = (step: string) => void;

// 仅本机入口调用。受管服务、收件端和候选不持有这个入口或预授权。
export function localTransferCheck(pins: TransferPins, local: () => string, progress: Progress) {
  const image = local();
  guard(!inspect(transferLock));
  const host = inspectTransferHost(pins, progress);
  const plan = { pins, image, policy: host.policy };
  progress("STATE");
  const existing = readTransfer(plan);
  function account(current: SealedTransfer) {
    progress("DISABLED");
    sameTransfer(plan, current);
    disabledTransfer(current.binding);
  }
  if (existing) account(existing);
  else {
    progress("PUBLIC");
    stagedPublic(pins);
  }
  progress("SLOT");
  const uid = existing?.binding.uid ?? vacantTransfer();
  const phrase = (existing ? "ROLLBACK" : "PREPARE") + " 164 " + pins.key.slice(0, 8);
  const check = () => {
    progress("RECHECK");
    guard(local() === image);
    guard(isDeepStrictEqual(inspectTransferHost(pins, progress), host));
  };
  function vacant() {
    progress("VACANT");
    guard(!inspect(transferHome) && vacantTransfer() === uid);
    stagedPublic(pins);
  }
  return {
    image,
    uid,
    phrase,
    existing: !!existing,
    finish(answer: string) {
      if (answer === "CHECK") {
        check();
        if (existing) account(existing);
        else vacant();
        guard(!inspect(transferLock));
        return "CHECK OK - NO CHANGE";
      }
      guard(answer === phrase);
      progress("LOCK");
      exclusively(() => {
        check();
        if (existing) {
          account(existing);
          guard(local() === image);
          sameTransfer(plan, existing);
          progress("USERDEL");
          // 不删除家目录、文件、附加组或进程。匹配的私有组由系统按已核对的默认策略清退。
          command("/usr/sbin/userdel", [transferUser], manual);
          progress("REMOVED");
          vacantTransfer(uid);
          check();
          vacantTransfer(uid);
          progress("RETRACT");
          retireTransfer(plan, existing);
        } else {
          vacant();
          progress("SEAL");
          const record = sealTransfer(plan, uid);
          check();
          progress("RESERVE");
          guard(vacantTransfer() === uid);
          sameTransfer(plan, record);
          progress("USERADD");
          // 不指定密码，系统默认锁定。账号已过期、shell 拒绝登录，家目录只允许 root 进入。
          command(
            "/usr/sbin/useradd",
            [
              "--system",
              "--user-group",
              "--uid",
              String(uid),
              "--no-log-init",
              "--no-create-home",
              "--home-dir",
              transferHome,
              "--shell",
              suspended,
              "--expiredate",
              "1970-01-02",
              "--comment",
              record.binding.tag,
              transferUser
            ],
            manual
          );
          // shadow 4.13 在 --system 模式可能忽略 --expiredate。仅本次新建并已核对
          // 身份、停用 shell、锁、组及空闲的原件可补一次纪元第 1 天。旧件不自动修补。
          progress("CREATED");
          sameTransfer(plan, record);
          if (transferExpiry(record.binding) === "unset") {
            check();
            progress("EXPIRY_TARGET");
            sameTransfer(plan, record);
            guard(transferExpiry(record.binding) === "unset");
            guard(local() === image);
            sameTransfer(plan, record);
            progress("EXPIRE");
            command("/usr/bin/chage", ["--expiredate", "1", transferUser], manual);
          }
          account(record);
          check();
          account(record);
        }
      });
      return existing ? "ROLLED BACK - SEALED ACCOUNT REMOVED" : "PREPARED - DISABLED ONLY";
    }
  };
}
