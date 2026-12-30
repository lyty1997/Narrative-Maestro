# 作者：lyty1997（Vincent-lu）
# GitHub：https://github.com/lyty1997
# 文件摘要：只在 168 暂存无触发器的任务模板。不会登记任务、取得口令、授予登录权或启用运行。
param([Parameter(Mandatory=$true)][ValidatePattern('^[0-9a-fA-F]{64}$')][string]$WorkerHash)
$ErrorActionPreference='Stop'
$base='C:\ProgramData\NarrativeMaestroLab'
$root=Join-Path $base 'managed'
$source=Join-Path $base 'staged-worker\NM348Worker.exe'
$worker=Join-Path $root 'NM348Worker.exe'
$uuid=(Get-CimInstance -ClassName Win32_ComputerSystemProduct).UUID
if($env:COMPUTERNAME -ne 'nm-35d23f71' -or $uuid -ne '35d23f71-14f3-4621-a6ff-ec6451273084'){throw 'instance'}
$admin='S-1-5-32-544'
$system='S-1-5-18'
$domain='S-1-5-21-2676549432-1928465842-3074821527-'
$users=@('nm-lab-a','nm-lab-b')
$subjects=@(($domain+'1003'),($domain+'1004'))
function Assert-WorkerPath([string]$file) {
    $item=Get-Item -LiteralPath $file -Force
    if($item.FullName -cne $file -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)){throw 'path'}
    $acl=Get-Acl -LiteralPath $file
    if($acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -notin $system,$admin){throw 'owner'}
    foreach($entry in $acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])){
        if($entry.AccessControlType -ne 'Allow'){throw 'unexpected deny'}
        if($entry.IdentityReference.Value -notin $admin,$system -and ([long]$entry.FileSystemRights -band 0xD0156)){throw 'writable'}
    }
}
foreach($file in $base,(Split-Path $source -Parent),$source){Assert-WorkerPath $file}
if((Get-FileHash -LiteralPath $source).Hash -ne $WorkerHash -or (Test-Path -LiteralPath $root)){throw 'exists or digest'}
$service=New-Object -ComObject 'Schedule.Service'
$service.Connect()
$tasks=$service.GetFolder('\').GetTasks(1)
$definitions=@()
foreach($i in 0,1){
    $user=$users[$i]
    $name='NM348-Managed-'+('A','B')[$i]
    $local=Get-LocalUser -Name $user
    $sid=$local.SID.Value
    if(!$local.Enabled -or $sid -ne $subjects[$i] -or (Get-LocalGroupMember -SID $admin).SID -contains $local.SID){throw 'ordinary account required'}
    if(@($tasks | Where-Object {$_.Name -eq $name}).Count){throw 'task exists'}
    $def=$service.NewTask(0)
    $def.RegistrationInfo.URI='\'+$name
    $def.RegistrationInfo.Description='NM348 isolated test only. On demand. Requires a separate local approval.'
    $def.Principal.UserId=$sid
    $def.Principal.LogonType=1 # TASK_LOGON_PASSWORD: entered only in the Windows dialog
    $def.Principal.RunLevel=0
    $def.Settings.Enabled=$true
    $def.Settings.Hidden=$false
    $def.Settings.AllowDemandStart=$true
    $def.Settings.DisallowStartIfOnBatteries=$false
    $def.Settings.StopIfGoingOnBatteries=$false
    $def.Settings.StartWhenAvailable=$false
    $def.Settings.WakeToRun=$false
    $def.Settings.MultipleInstances=2
    $def.Settings.ExecutionTimeLimit='PT45M'
    $action=$def.Actions.Create(0)
    $action.Path=$worker
    $action.WorkingDirectory=$root
    $copy=$service.NewTask(0)
    $copy.XmlText=$def.XmlText
    $id=$copy.Principal.UserId
    if($id -notlike 'S-1-*'){$id=[Security.Principal.NTAccount]::new($id).Translate([Security.Principal.SecurityIdentifier]).Value}
    if($copy.Triggers.Count -ne 0 -or $copy.Actions.Count -ne 1 -or $copy.Actions.Item(1).Path -cne $worker -or
       $copy.Actions.Item(1).Arguments -or $id -ne $sid -or $copy.Principal.LogonType -ne 1 -or
       $copy.Principal.RunLevel -ne 0 -or $copy.Settings.MultipleInstances -ne 2 -or $copy.Settings.RestartCount){throw 'definition'}
    $definitions+=@{Name=$name;Xml=$def.XmlText}
}
$acl=[Security.AccessControl.DirectorySecurity]::new()
$acl.SetAccessRuleProtection($true,$false)
$acl.SetOwner([Security.Principal.SecurityIdentifier]::new($admin))
foreach($s in @($admin,$system)+$subjects){
    $rights=if($s -in $admin,$system){'FullControl'}else{'ReadAndExecute'}
    $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]::new($s),$rights,'ContainerInherit,ObjectInherit','None','Allow'))
}
$null=[IO.Directory]::CreateDirectory($root,$acl)
Assert-WorkerPath $root
[IO.File]::Copy($source,$worker,$false)
Assert-WorkerPath $worker
if((Get-FileHash -LiteralPath $worker).Hash -ne $WorkerHash){throw 'worker'}
foreach($template in $definitions){
    $path=Join-Path $root ($template.Name+'.xml')
    $out=[IO.File]::Open($path,'CreateNew','Write','None')
    try {
        $bytes=[Text.Encoding]::Unicode.GetPreamble()+[Text.Encoding]::Unicode.GetBytes($template.Xml)
        $out.Write($bytes,0,$bytes.Length)
        $out.Flush($true)
    } finally {$out.Dispose()}
    Assert-WorkerPath $path
    $check=$service.NewTask(0)
    $check.XmlText=[IO.File]::ReadAllText($path)
    if($check.XmlText -cne $template.Xml){throw 'xml verification'}
    Write-Output ($template.Name+' limited / no triggers / no arguments')
}
if(@(Get-ChildItem -LiteralPath $root -Force).Count -ne 3){throw 'unexpected content'}
Write-Output '168 TASK TEMPLATES READY / not registered / not activated'
