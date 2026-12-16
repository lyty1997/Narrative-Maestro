/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：只对显式选择的终端联验透传标准输入，在分配隔离资源前拒绝错误参数。
 */

import { isatty } from "node:tty";

/** @param {readonly string[]} args 运行时场景和选项 */
export function interactiveCli(args, input = isatty(0), output = isatty(1)) {
  if (args[0] !== "cli-m1" || args.length === 1) return false;
  const options = args.slice(args[1] === "--" ? 2 : 1);
  if (options.length !== 1 || options[0] !== "--interactive")
    throw new Error("用法为 pnpm test:cli:m1 或 pnpm test:cli:m1 --interactive");
  if (!input || !output) throw new Error("交互演练必须在真实终端输入和查看结果，不能用管道预填或重定向。");
  return true;
}
