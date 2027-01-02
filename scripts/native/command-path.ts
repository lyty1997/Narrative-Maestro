/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：仅为交互式安装预览和登记 Windows 用户命令路径，保留同名命令与其他路径原文。
 */

import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import type { Registration } from "./package.ts";

// 所有目录都经标准输入传入。按原类型读取未经展开的用户 PATH，变更前重新比对。
// 归属标记只记录本程序添加的完整目录，不认领原本已有的用户路径。
const userPath = String.raw`
$ErrorActionPreference="Stop"
[Console]::InputEncoding=[Text.Encoding]::UTF8
[Console]::OutputEncoding=[Text.Encoding]::UTF8
$data=ConvertFrom-Json -InputObject ([Console]::In.ReadToEnd())
$key=[Microsoft.Win32.Registry]::CurrentUser.OpenSubKey("Environment",$true)
$raw=[string]$key.GetValue("Path","",[Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
$kind=if($key.GetValueNames() -contains "Path"){$key.GetValueKind("Path")}else{[Microsoft.Win32.RegistryValueKind]::String}
if($kind -notin @("String","ExpandString")){exit 1}
$old=[string]$data.old
$new=[string]$data.next
$marker="NarrativeMaestroCommandDir"
$owned=[string]$key.GetValue($marker,"",[Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
if($owned -and $owned -ne $old){
 # 旧版可能已经升级登记但未同步 PATH。只处理同一安装根下由本程序登记的版本目录。
 if(!$old -or [IO.Path]::GetDirectoryName($owned) -cne [IO.Path]::GetDirectoryName($old) -or [IO.Path]::GetFileName($owned) -cnotmatch '^v[0-9]+\.[0-9]+\.[0-9]+$'){exit 2}
}
$parts=@()
if($raw){$parts=@($raw.Split(";"))}
if($owned -and (@($parts | Where-Object {$_ -ceq $owned}).Count -ne 1)){exit 2}
if($new){
 # 新终端从系统和用户登记重建路径。启动安装器的旧进程可能仍保留已升级的历史目录。
 $machine=[Environment]::GetEnvironmentVariable("Path",[EnvironmentVariableTarget]::Machine)
 foreach($dir in @(([string]$machine).Split(";"))+$parts){
  $dir=[Environment]::ExpandEnvironmentVariables($dir.Trim('"'))
  if(!$dir -or $dir -eq $owned -or $dir -eq $new -or $dir -notmatch "^[a-zA-Z]:\\"){continue}
  foreach($extension in @("exe","cmd","bat","com","ps1")){
   if([IO.File]::Exists([IO.Path]::Combine($dir,"narrative-maestro."+$extension))){exit 2}
  }
 }
 if(!$owned -and $parts -contains $new){exit 2}
}
$updated=@(foreach($part in $parts){if($owned -and $part -ceq $owned){if($new){$new}}else{$part}})
if(!$owned -and $new){$updated+=$new}
$value=$updated -join ";"
if($value.Length -gt 32000){exit 1}
if($value -ceq $raw){exit 0}
$before=[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($raw+"|"+$kind+"|"+$owned))
if(!$data.before){[Console]::Write($before);exit 0}
if($before -cne $data.before){exit 2}
$key.SetValue("Path",$value,$kind)
try{
 if($new){$key.SetValue($marker,$new)}else{$key.DeleteValue($marker,$false)}
}catch{
 $key.SetValue("Path",$raw,$kind)
 throw
}
$key.Close()
Add-Type -Namespace Maestro -Name Settings -MemberDefinition '[System.Runtime.InteropServices.DllImport("user32.dll",CharSet=System.Runtime.InteropServices.CharSet.Unicode)] public static extern System.IntPtr SendMessageTimeout(System.IntPtr h, uint m, System.UIntPtr w, string l, uint f, uint t, out System.UIntPtr r);'
$result=[UIntPtr]::Zero
[void][Maestro.Settings]::SendMessageTimeout([IntPtr]65535,26,[UIntPtr]::Zero,"Environment",2,1500,[ref]$result)
`;
export function previewCommandPath(
  prior?: Registration,
  next?: Registration,
  graphical = false
): () => boolean {
  const skip = () => false;
  if (process.platform !== "win32" || (!graphical && (!process.stdin.isTTY || !process.stdout.isTTY)))
    return skip;
  const old = prior ? dirname(prior.path) : "";
  const directory = next ? dirname(next.path) : "";
  if (/[;%]/u.test(directory)) {
    console.log("目录包含路径分隔符或变量标记，请使用程序绝对路径。");
    return skip;
  }
  if (process.env["SystemRoot"]?.toLowerCase() !== "c:\\windows") {
    console.log("未核实的系统目录，用户 PATH 保持不变。");
    return skip;
  }
  const exe = join("C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const check = (before?: string) =>
    spawnSync(exe, ["-NoProfile", "-NonInteractive", "-Command", userPath], {
      windowsHide: true,
      shell: false,
      timeout: 15000,
      maxBuffer: 262144,
      encoding: "utf8",
      input: JSON.stringify({ old, next: directory, before })
    });
  const snapshot = check();
  if (snapshot.status !== 0) {
    console.log("已保留用户 PATH。请检查同名命令或用户环境，使用已登记的绝对路径。");
    return skip;
  }
  if (!snapshot.stdout) return () => true;
  console.log(
    directory ? "将为新终端设置当前用户 PATH，目录为" : "将从当前用户 PATH 移除原登记目录",
    directory || old
  );
  return () => {
    const result = check(snapshot.stdout);
    if (result.status !== 0) {
      console.error("程序登记已完成，用户 PATH 变更或通知未核实，请检查同名命令并使用绝对路径。");
      process.exitCode = 1;
      return false;
    }
    return true;
  };
}
