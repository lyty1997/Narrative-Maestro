/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：仅在测试临时目录中竞争同一调度锁，使用合成到期时刻，无窗口、连接或真实凭据。
 */

import { once } from "node:events";
import { z } from "zod";
import { createUuidV7 as uuid } from "@narrative-maestro/shared";
import { ReminderIndex } from "../../scripts/native/reminder-index.ts";
import { serveReminders } from "../../scripts/native/reminder-service.ts";

// 只针对调用方新建的临时目录，不创建或读取真实设备设置。即使异常，测试也只存活有限时间。
const index = new ReminderIndex(z.string().min(1).parse(process.argv[2]));
const signal = AbortSignal.timeout(14000);
process.stdin.resume();
await once(process.stdin, "end", { signal });
const ticket = z.uuid().parse(process.env["NM_TEST_TICKET"]);
if (index.take(ticket)) {
  const grant = uuid();
  await serveReminders(
    index,
    signal,
    (job) => ({
      channel: () => ({
        status: () => {
          process.stdout.write("active\n");
          return Promise.resolve({
            scope: "catalog",
            binding: {
              session_id: job.id,
              assistant: "antigravity",
              mode: "independent",
              device_name: "测试"
            },
            grant_id: grant,
            expires_at: job.until
          });
        },
        continueAfterClick: () => Promise.reject(new Error("不应确认"))
      }),
      revoked: () => {
        throw new Error("不应模拟撤权");
      }
    }),
    {
      view: () => () => {
        throw new Error("不应展示窗口");
      },
      close: () => Promise.resolve()
    }
  );
  if (signal.aborted) process.exitCode = 3;
} else process.stdout.write("skip\n");
