/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：按原申请使用 Windows Hello，本人绑定时只导出公开部分，续期时只签写作机挑战。
 */

import { execFile, spawnSync } from "node:child_process";
import { z } from "zod";

// Windows PowerShell 自带 WinRT 投影。请求仅取当前用户、当前申请的密钥，
// 本人交互由 Windows 承担。取消、系统不可用或已有同名密钥均不能替换旧凭据。
// .NET Framework 的固定系统程序集。避免在短挑战期限内让 Add-Type 为短名称查找候选文件。
export const winrtAssembly =
  "System.Runtime.WindowsRuntime, Version=4.0.0.0, Culture=neutral, PublicKeyToken=b77a5c561934e089";
export const loadProjection = `[void][System.Reflection.Assembly]::Load('${winrtAssembly}')`;
const setup = String.raw`
$ErrorActionPreference = "Stop"
${loadProjection}
$manager = [Windows.Security.Credentials.KeyCredentialManager,Windows.Security.Credentials,ContentType=WindowsRuntime]
$option = [Windows.Security.Credentials.KeyCredentialCreationOption,Windows.Security.Credentials,ContentType=WindowsRuntime]
$resultType = [Windows.Security.Credentials.KeyCredentialRetrievalResult,Windows.Security.Credentials,ContentType=WindowsRuntime]
$signedType = [Windows.Security.Credentials.KeyCredentialOperationResult,Windows.Security.Credentials,ContentType=WindowsRuntime]
$crypto = [Windows.Security.Cryptography.CryptographicBuffer,Windows.Security.Cryptography,ContentType=WindowsRuntime]
$async = $null
foreach ($method in [System.WindowsRuntimeSystemExtensions].GetMethods()) {
    if ($method.Name -eq "AsTask" -and $method.IsGenericMethod -and
        $method.GetGenericArguments().Length -eq 1 -and $method.GetParameters().Length -eq 1 -and
        $method.GetParameters()[0].ParameterType.Name -like "IAsyncOperation*") {
        $async = $method
        break
    }
}
if ($null -eq $async) { exit 1 }
$name = [Console]::ReadLine()
if ([string]::IsNullOrEmpty($name)) { exit 42 }
`;
const create =
  setup +
  String.raw`
$created = $manager::RequestCreateAsync($name, $option::FailIfExists)
$task = $async.MakeGenericMethod($resultType).Invoke($null, @($created))
$result = $task.GetAwaiter().GetResult()
if ($result.Status.ToString() -ne "Success") { exit 1 }
[Console]::Write($crypto::EncodeToBase64String($result.Credential.RetrievePublicKey()))
`;
// 只打开已有凭据。确认原登记仍匹配后直接请求系统签名，不能用“已验证”开关替代。
const sign =
  setup +
  String.raw`
$expected = [Console]::ReadLine()
$bytes = $crypto::DecodeFromBase64String([Console]::ReadLine())
if ($bytes.Length -ne 32) { exit 1 }
$opened = $manager::OpenAsync($name)
$task = $async.MakeGenericMethod($resultType).Invoke($null, @($opened))
$key = $task.GetAwaiter().GetResult()
if ($key.Status.ToString() -ne "Success") { exit 1 }
if ($crypto::EncodeToBase64String($key.Credential.RetrievePublicKey()) -cne $expected) { exit 1 }
$pending = $key.Credential.RequestSignAsync($bytes)
$task = $async.MakeGenericMethod($signedType).Invoke($null, @($pending))
$result = $task.GetAwaiter().GetResult()
if ($result.Status.ToString() -ne "Success") { exit 1 }
[Console]::Write($crypto::EncodeToBase64String($result.Result))
`;
export function helloName(requestId: string): string {
  return "NarrativeMaestro/" + z.uuid().parse(requestId);
}
function runtime(program: string) {
  if (process.platform !== "win32" || process.env["SystemRoot"]?.toLowerCase() !== "c:\\windows")
    throw new Error("本人验证不可用");
  const cwd = "C:\\Windows\\System32";
  return {
    exe: cwd + "\\WindowsPowerShell\\v1.0\\powershell.exe",
    args: ["-NoLogo", "-NoProfile", "-NonInteractive", "-STA", "-Command", program],
    options: {
      cwd,
      shell: false,
      windowsHide: true,
      timeout: 120000,
      maxBuffer: 4096,
      killSignal: "SIGKILL",
      env: {
        NODE_ENV: "production",
        SystemRoot: "C:\\Windows",
        WINDIR: "C:\\Windows",
        PATH: cwd,
        PSModulePath: cwd + "\\WindowsPowerShell\\v1.0\\Modules",
        USERPROFILE: process.env["USERPROFILE"]
      }
    } as const
  };
}
// 供 Windows 构建机以空输入核对两段受控脚本。没有名称就退出，不访问凭据。
export function helloProjectionChecks() {
  return [runtime(create), runtime(sign)];
}
export function bindHello(requestId: string): string {
  const { exe, args, options } = runtime(create);
  const result = spawnSync(exe, args, {
    ...options,
    input: helloName(requestId) + "\n",
    stdio: ["pipe", "pipe", "ignore"]
  });
  if (result.error || result.status !== 0) throw new Error("未能绑定本人验证");
  return Buffer.from(z.base64().min(1).max(2048).parse(result.stdout.toString("utf8")), "base64").toString(
    "base64url"
  );
}

export interface HelloBinding {
  readonly requestId: string;
  readonly publicKey: string;
}

// 挑战和公钥经专用管道传入。关闭提醒、用户取消、超时或无法核对均不产生确认。
export async function signHello(
  binding: HelloBinding,
  bytes: Buffer,
  timeout: number,
  signal: AbortSignal
): Promise<Buffer | undefined> {
  if (
    process.platform !== "win32" ||
    bytes.length !== 32 ||
    !Number.isFinite(timeout) ||
    timeout < 1 ||
    signal.aborted
  )
    return;
  const { exe, args, options } = runtime(sign);
  const key = Buffer.from(z.base64url().min(1).max(2048).parse(binding.publicKey), "base64url");
  const input = [helloName(binding.requestId), key.toString("base64"), bytes.toString("base64"), ""].join(
    "\n"
  );
  return new Promise((resolve) => {
    const child = execFile(
      exe,
      args,
      { ...options, encoding: "buffer", timeout: Math.min(120000, Math.floor(timeout)), signal },
      (error, out) => {
        try {
          if (error || signal.aborted) {
            resolve(undefined);
            return;
          }
          const value = z.base64().min(1).max(2048).safeParse(out.toString("utf8"));
          resolve(value.success ? Buffer.from(value.data, "base64") : undefined);
        } finally {
          out.fill(0);
        }
      }
    );
    child.stdin?.on("error", () => {
      if (child.exitCode === null) child.kill("SIGKILL");
    });
    child.stdin?.end(input);
  });
}
