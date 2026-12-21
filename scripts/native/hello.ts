/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：仅在作者选择后创建独立的 Windows Hello 设备密钥，只允许导出公开部分。
 */

import { spawnSync } from "node:child_process";
import { z } from "zod";

// Windows PowerShell 自带 WinRT 投影。请求仅取当前用户、当前申请的密钥，
// 本人交互由 Windows 承担。取消、系统不可用或已有同名密钥均不能替换旧凭据。
const create = String.raw`
$ErrorActionPreference = "Stop"
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$manager = [Windows.Security.Credentials.KeyCredentialManager,Windows.Security.Credentials,ContentType=WindowsRuntime]
$option = [Windows.Security.Credentials.KeyCredentialCreationOption,Windows.Security.Credentials,ContentType=WindowsRuntime]
$resultType = [Windows.Security.Credentials.KeyCredentialRetrievalResult,Windows.Security.Credentials,ContentType=WindowsRuntime]
$crypto = [Windows.Security.Cryptography.CryptographicBuffer,Windows.Security.Cryptography,ContentType=WindowsRuntime]
$async = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
    $_.Name -eq "AsTask" -and $_.IsGenericMethod -and
    $_.GetGenericArguments().Length -eq 1 -and $_.GetParameters().Length -eq 1 -and
    $_.GetParameters()[0].ParameterType.Name -like "IAsyncOperation*"
} | Select-Object -First 1
$name = [Console]::ReadLine()
$created = $manager::RequestCreateAsync($name, $option::FailIfExists)
$task = $async.MakeGenericMethod($resultType).Invoke($null, @($created))
$result = $task.GetAwaiter().GetResult()
if ($result.Status.ToString() -ne "Success") { exit 1 }
[Console]::Write($crypto::EncodeToBase64String($result.Credential.RetrievePublicKey()))
`;
export function helloName(requestId: string): string {
  return "NarrativeMaestro/" + z.uuid().parse(requestId);
}
export function bindHello(requestId: string): string {
  if (process.platform !== "win32" || process.env["SystemRoot"]?.toLowerCase() !== "c:\\windows")
    throw new Error("本人验证不可用");
  const cwd = "C:\\Windows\\System32";
  const result = spawnSync(
    cwd + "\\WindowsPowerShell\\v1.0\\powershell.exe",
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-STA", "-Command", create],
    {
      input: helloName(requestId) + "\n",
      cwd,
      shell: false,
      windowsHide: true,
      timeout: 120000,
      maxBuffer: 4096,
      killSignal: "SIGKILL",
      stdio: ["pipe", "pipe", "ignore"],
      env: {
        NODE_ENV: "production",
        SystemRoot: "C:\\Windows",
        WINDIR: "C:\\Windows",
        PATH: cwd,
        USERPROFILE: process.env["USERPROFILE"]
      }
    }
  );
  if (result.error || result.status !== 0) throw new Error("未能绑定本人验证");
  return Buffer.from(z.base64().min(1).max(2048).parse(result.stdout.toString("utf8")), "base64").toString(
    "base64url"
  );
}
