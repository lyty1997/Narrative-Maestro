/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：受管服务只核验固定收件区及本机已核准的专用传送身份。
 */
import { execFileSync } from "node:child_process";
import { guard } from "./lab.ts";
import type { DesktopTransfer } from "./desktop-intake.ts";
import { requireDesktopService } from "./managed-scheduler-program.ts";

const inbox = String.raw`C:\ProgramData\NarrativeMaestroLab\transfer\inbox`;
export const inboxProgram =
  requireDesktopService +
  String.raw`
$dir='C:\ProgramData\NarrativeMaestroLab\transfer\inbox'
$account=[Security.Principal.NTAccount]::new('NM-35D23F71','nm-lab-transfer')
$sid=$account.Translate([Security.Principal.SecurityIdentifier]).Value
if($sid -cne 'S-1-5-21-2676549432-1928465842-3074821527-1005'){exit 31}
$reject=[IO.FileAttributes]::ReparsePoint
if([IO.File]::GetAttributes($dir) -band $reject){exit 31}
$acl=[IO.Directory]::GetAccessControl($dir)
if(!$acl.AreAccessRulesProtected -or $acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -cne 'S-1-5-32-544'){exit 31}
$count=0
foreach($file in [IO.Directory]::EnumerateFileSystemEntries($dir)){
  ++$count
  if($count -gt 16 -or ([IO.File]::GetAttributes($file) -band ($reject -bor [IO.FileAttributes]::Directory))){exit 31}
  $owner=[IO.File]::GetAccessControl($file).GetOwner([Security.Principal.SecurityIdentifier])
  if($owner.Value -cne $sid){exit 31}
}
if($count -lt 1){exit 31}
[Console]::WriteLine('OWNED')
`;

// 限定宿主、服务、账号和绝对目录，不向 PowerShell 传递文件名、任务数据或远端参数。
export const windowsInbox: DesktopTransfer = Object.freeze({
  owners(path: string) {
    guard(process.platform === "win32" && process.arch === "x64" && path === inbox);
    const system = "C:\\Windows\\System32";
    const result = execFileSync(
      system + "\\WindowsPowerShell\\v1.0\\powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", inboxProgram],
      {
        cwd: system,
        windowsHide: true,
        env: {
          NODE_ENV: "test",
          SystemRoot: "C:\\Windows",
          WINDIR: "C:\\Windows",
          PATH: system + ";C:\\Windows"
        },
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 7000,
        maxBuffer: 128
      }
    );
    return result.equals(Buffer.from("OWNED\r\n"));
  }
});
