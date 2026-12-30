/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在管理端和普通任务各自核对当前账号的双机终态与设备绑定。
 */
import { join } from "node:path";
import { z } from "zod";
import { checkedBytes } from "../native/files.ts";
import { parseLabRecord } from "./dedicated.ts";
import { guard, owner, type Owner } from "./lab.ts";

const progress = owner.pick({ run: true, build: true, round: true }).extend({
  key: z.enum(["a", "b"]),
  stage: z.enum(["revoked", "restored"]),
  bound: z.hash("sha256")
});
export function verifyDesktopProgress(
  dir: string,
  job: Pick<Owner, "run" | "build" | "round">,
  key: "a" | "b",
  bound: string
) {
  const mark = parseLabRecord(checkedBytes(join(dir, "progress.json"), 512), progress);
  guard(mark.run === job.run && mark.round === job.round && mark.build === job.build && mark.key === key);
  guard(mark.stage === (key === "a" ? "revoked" : "restored") && mark.bound === bound);
}
