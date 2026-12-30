/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：只在 168 的专用服务令牌中调用系统 COM。程序、任务和参数固定，不拼接远程输入。
 */
export const requireDesktopService = String.raw`
$ErrorActionPreference='Stop'
$identity=[Security.Principal.WindowsIdentity]::GetCurrent()
if($identity.User.Value -ne 'S-1-5-19' -or [Diagnostics.Process]::GetCurrentProcess().SessionId -ne 0 -or
   [Environment]::MachineName -ine 'nm-35d23f71' -or ![Environment]::Is64BitProcess){exit 31}
$serviceSid=[Security.Principal.NTAccount]::new('NT SERVICE','NM348Desktop').Translate([Security.Principal.SecurityIdentifier])
if(![Security.Principal.WindowsPrincipal]::new($identity).IsInRole($serviceSid)){exit 31}
`;
export const schedulerProgram =
  requireDesktopService +
  String.raw`
if($env:NM_MODE -cne 'inspect' -and $env:NM_MODE -cne 'launch'){exit 31}
$ErrorActionPreference='Stop'
$slot=$env:NM_SLOT
if($slot -cne 'A' -and $slot -cne 'B'){exit 31}
$name='NM348-Managed-'+$slot
$root='C:\ProgramData\NarrativeMaestroLab\managed'
$worker=Join-Path $root 'NM348Worker.exe'
$account='nm-lab-'+$slot.ToLowerInvariant()
if($slot -ceq 'A'){
  $hash='a85aaba318c736ea865b1653237fb28f860b0222acf9104e2d4af562e04c022e'
  $rid='1003'
}else{
  $hash='5934104af3422b50f292b8a3b033c4be11e638d75896dc26bc5f7450922e769c'
  $rid='1004'
}
$expectedSid='S-1-5-21-2676549432-1928465842-3074821527-'+$rid
$service=New-Object -ComObject Schedule.Service
$service.Connect()
$folder=$service.GetFolder('\')
function Get-FixedLabTask {
  $entry=$folder.GetTask($name)
  $definition=$entry.Definition
  $action=$definition.Actions.Item(1)
  $principal=$definition.Principal
  $settings=$definition.Settings
  if($entry.Path -cne ('\'+$name) -or !$entry.Enabled -or $definition.Triggers.Count -ne 0 -or
     $definition.Actions.Count -ne 1 -or $action.Type -ne 0 -or $action.Path -cne $worker -or
     $action.Arguments -or $action.WorkingDirectory -cne $root -or $principal.UserId -ine $account -or
     $principal.LogonType -ne 1 -or $principal.RunLevel -ne 0 -or !$settings.AllowDemandStart -or
     $settings.MultipleInstances -ne 2 -or $settings.RestartCount -ne 0 -or $settings.ExecutionTimeLimit -cne 'PT45M'){
    throw 'definition'
  }
  $sid=[Security.Principal.NTAccount]::new('NM-35D23F71',$account).Translate([Security.Principal.SecurityIdentifier])
  if($sid.Value -ne $expectedSid){throw 'account'}
  $sha=[Security.Cryptography.SHA256]::Create()
  try {
    $observed=[BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::Unicode.GetBytes($entry.Xml))).Replace('-','')
    if($observed -ine $hash){throw 'drift'}
    $stream=[IO.File]::OpenRead($worker)
    try{$binary=[BitConverter]::ToString($sha.ComputeHash($stream)).Replace('-','')}finally{$stream.Dispose()}
    if($binary -cne 'D57E70D31573B3A0A61894475FAB4D779BCE971BE4E050F735CADF3EDA83ED7F'){throw 'worker'}
  }finally{$sha.Dispose()}
  return $entry
}
function Confirm-LabIdle {
  $task=Get-FixedLabTask
  if($task.State -ne 3 -or $task.GetInstances(0).Count -ne 0){throw 'busy'}
  return $task
}
function Confirm-LabApproval {
  try{$null=[IO.File]::GetAttributes($root+'\STOP');throw 'stopped'}catch [IO.FileNotFoundException]{}
  if([IO.File]::ReadAllText($root+'\approved-runner.sha256') -cnotmatch '\A[0-9a-f]{64}\z'){throw 'runner'}
}
Confirm-LabApproval
$null=Confirm-LabIdle
if($env:NM_MODE -ceq 'inspect'){[Console]::WriteLine('IDLE');exit 0}
[Console]::WriteLine('READY '+$slot)
[Console]::Out.Flush()
$pipe=[Console]::OpenStandardInput()
if($pipe.ReadByte() -ne 71){exit 32}
$disconnected=$pipe.ReadAsync([byte[]]::new(1),0,1)
$entry=Confirm-LabIdle
Confirm-LabApproval
if($disconnected.IsCompleted){exit 32}
$instance=$entry.Run($null)
$guid=[guid]$instance.InstanceGuid
if($guid -eq [guid]::Empty){exit 33}
$matched=$false
$completed=$false
$timer=[Diagnostics.Stopwatch]::StartNew()
try {
while($timer.Elapsed.TotalMinutes -lt 45){
  if($disconnected.IsCompleted){throw 'parent'}
  Confirm-LabApproval
  $task=$folder.GetTask($name)
  $list=$task.GetInstances(0)
  if($list.Count -eq 0 -and $task.State -eq 3){
    if(!$matched){throw 'unconfirmed'}
    $final=Confirm-LabIdle
    if($final.LastTaskResult -ne 0 -or $disconnected.IsCompleted){throw 'result'}
    $completed=$true
    [Console]::WriteLine('DONE '+$slot+' '+$guid.ToString('D'))
    exit 0
  }
  if($list.Count -gt 1 -or ($list.Count -eq 1 -and [guid]$list.Item(1).InstanceGuid -ne $guid)){throw 'instance'}
  if(!$matched -and $list.Count -eq 1 -and $task.State -eq 4){
    $matched=$true
    [Console]::WriteLine('RUNNING '+$slot+' '+$guid.ToString('D'))
    [Console]::Out.Flush()
  }
  if(!$matched -and $timer.Elapsed.TotalSeconds -gt 10){throw 'timeout'}
  [Threading.Thread]::Sleep(200)
}
throw 'timeout'
} finally {
  if(!$completed -and [guid]$instance.InstanceGuid -eq $guid){
    $instance.Stop()
  }
}
`;
