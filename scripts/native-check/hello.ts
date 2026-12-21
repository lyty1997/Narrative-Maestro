/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：以相同空输入区分 Windows 系统模块、类型投影和管道读取，不读取或创建任何密钥。
 */

import { spawnSync } from "node:child_process";
import { helloProjectionChecks } from "../native/hello.ts";

type Program = ReturnType<typeof helloProjectionChecks>[number];

// 输入固定为空。故障时仅打印枚举出的阶段和进程状态，绝不输出 PowerShell 诊断或环境。
function measure({ exe, args, options }: Program, env: NodeJS.ProcessEnv, label: string, stages = false) {
  const program = args.at(-1);
  if (!program) throw new Error("没有验证脚本");
  const launched = stages
    ? [
        ...args.slice(0, -1),
        "[Console]::WriteLine('start')\n" +
          program
            .replace("$manager =", "[Console]::WriteLine('assembly')\n$manager =")
            .replace("$async =", "[Console]::WriteLine('types')\n$async =")
            .replace("$name =", "[Console]::WriteLine('bridge')\n$name =")
            .replace(
              "if ([string]::IsNullOrEmpty($name))",
              "[Console]::WriteLine('input')\nif ([string]::IsNullOrEmpty($name))"
            )
      ]
    : args;
  const started = Date.now();
  const result = spawnSync(exe, launched, {
    ...options,
    env,
    timeout: 15000,
    input: "\n",
    stdio: ["pipe", "pipe", "ignore"]
  });
  const output: unknown = result.stdout;
  const stage =
    stages && Buffer.isBuffer(output)
      ? output
          .toString("utf8")
          .split(/\r?\n/u)
          .filter((s) => ["start", "assembly", "types", "bridge", "input"].includes(s))
          .at(-1)
      : undefined;
  const exit =
    result.error && "code" in result.error && result.error.code === "ETIMEDOUT"
      ? "超时"
      : (result.status ?? "启动中断");
  console.log(
    "Windows Hello 空输入",
    label,
    "状态",
    exit,
    "耗时毫秒",
    Date.now() - started,
    ...(stages ? ["已完成", stage ?? "未开始"] : [])
  );
  return result.status === 42 && !result.error && Buffer.isBuffer(output) && !output.length;
}

export function checkHelloProjection(): boolean {
  const [create, sign] = helloProjectionChecks();
  if (!create || !sign) return false;
  const env: NodeJS.ProcessEnv = { ...create.options.env };
  const prior = { ...env };
  delete prior["PSModulePath"];
  measure(create, prior, "默认模块目录");
  const ready = measure(create, env, "系统模块目录");
  if (ready) return measure(sign, env, "签名脚本");
  measure(create, env, "分段核对", true);
  const paths = { ...env };
  for (const name of ["SystemDrive", "ProgramFiles", "ProgramData", "TEMP", "TMP", "APPDATA", "LOCALAPPDATA"])
    paths[name] = process.env[name];
  measure(create, paths, "系统与用户目录对照", true);
  return false;
}
