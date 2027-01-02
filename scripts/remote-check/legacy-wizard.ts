/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：仅供隔离来宾兼容性测试，使用原文件向导回放 v2 存量设备登记。
 */
import { basename, dirname, join } from "node:path";
import { lines } from "../maestro/input.ts";
import { readRegistration } from "../native/files.ts";
import { addComputer } from "../native/wizard.ts";

// 仅允许验收目录中紧邻示例作品或切换目录的临时安装。不得接收任意安装路径。
const seat = dirname(process.cwd());
if (
  basename(seat) !== "第二台" ||
  basename(dirname(seat)) !== "lab" ||
  !basename(dirname(dirname(seat))).startsWith("nm-native-")
)
  throw Error("非隔离来宾目录");
const row = readRegistration(join(seat, "作者 工具"));
if (row?.entry.assistant !== "antigravity") throw Error("缺少隔离终端登记");
const input = lines(process.stdin);
try {
  process.exitCode = await addComputer(
    row,
    async () => {
      const line = await input.next();
      if (line.done || typeof line.value !== "string") throw Error("回放输入不完整");
      return line.value.replace(/\r$/u, "");
    },
    AbortSignal.timeout(40000)
  );
} finally {
  process.stdin.destroy();
}
