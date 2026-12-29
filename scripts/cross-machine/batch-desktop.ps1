# 作者：lyty1997（Vincent-lu）
# GitHub：https://github.com/lyty1997
# 文件摘要：在专用来宾的两个已登录普通桌面执行独立验收，任务结束后逐项核对再注销。
$ErrorActionPreference='Stop'
if ($env:COMPUTERNAME -ne 'nm-35d23f71' -or $env:USERNAME -ne 'lyzim' -or
    (Get-CimInstance Win32_ComputerSystemProduct).UUID -ne '35d23f71-14f3-4621-a6ff-ec6451273084') { throw 'instance' }
$cfg=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($encoded)) | ConvertFrom-Json
if($cfg.creative -and ($cfg.offline -or $cfg.legacy)){throw 'incompatible modes'}
$base='C:\ProgramData\NarrativeMaestroLab'
$run=$cfg.slot.slot
if($run -cnotmatch '^[0-9a-f]{24}$' -or $cfg.runner -notmatch '^runner[0-9]{1,3}$' -or
   $cfg.build -notin 'windows','linux' -or $cfg.round -notin 1,2) { throw 'invalid claim' }
$runner=Join-Path $base $cfg.runner
$node=Join-Path $runner 'node.exe'
$runs=Join-Path $base 'runs'
$slot=Join-Path $runs $run
$names=@('nm-lab-a','nm-lab-b')
function Assert-LabPath([string] $path) {
    $item=Get-Item -LiteralPath $path -Force
    if($item.FullName -cne $path -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {throw 'unsafe path'}
}
function Write-LabFile([string] $name,[string] $data) {
    $file=[IO.File]::Open((Join-Path $slot $name),[IO.FileMode]::CreateNew,[IO.FileAccess]::Write,[IO.FileShare]::None)
    try {
        $bytes=[Text.Encoding]::ASCII.GetBytes($data)
        $file.Write($bytes,0,$bytes.Length)
        $file.Flush($true)
    } finally { $file.Dispose() }
}
function Get-LabPrincipal([string] $name) {
    $user=Get-LocalUser -Name $name
    $who=$env:COMPUTERNAME+'\'+$name
    if(!$user.Enabled -or (Get-LocalGroupMember -SID S-1-5-32-544 | Where-Object SID -eq $user.SID)){ throw 'test identity' }
    $session=@(Get-Process -Name explorer -IncludeUserName -ErrorAction SilentlyContinue | Where-Object UserName -eq $who)
    if(!$session.Count -or !$session[0].SessionId){ throw 'no interactive session' }
    New-ScheduledTaskPrincipal -UserId $who -LogonType Interactive -RunLevel Limited
}
function Invoke-LabStep([string] $name,[string] $step) {
    $principal=Get-LabPrincipal $name
    $task='NM348-'+$run+'-'+$name+'-'+$step
    $line="windows-$step.mjs $run $name"
    if($step -eq 'live') { $line+=' '+$cfg.build+' '+$cfg.round }
    if($step -eq 'live' -and $cfg.offline) { $line+=' --offline' }
    if($step -eq 'live' -and $cfg.creative) { $line+=' --workbench' }
    $action=New-ScheduledTaskAction -Execute $node -WorkingDirectory $runner -Argument $line
    $settings=New-ScheduledTaskSettingsSet -ExecutionTimeLimit (New-TimeSpan -Minutes 45) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
    Register-ScheduledTask -TaskName $task -Principal $principal -Action $action -Settings $settings | Out-Null
    Start-ScheduledTask -TaskName $task
}
function Complete-LabStep([string] $name,[string] $step) {
    $task='NM348-'+$run+'-'+$name+'-'+$step
    $line="windows-$step.mjs $run $name"
    if($step -eq 'live') { $line+=' '+$cfg.build+' '+$cfg.round }
    if($step -eq 'live' -and $cfg.offline) { $line+=' --offline' }
    if($step -eq 'live' -and $cfg.creative) { $line+=' --workbench' }
    $job=Get-ScheduledTask -TaskName $task -TaskPath '\'
    if($job.Actions.Count -ne 1 -or $job.Actions[0].Execute -ne $node -or $job.Actions[0].Arguments -cne $line){throw 'task owner'}
    $elapsed=[System.Diagnostics.Stopwatch]::StartNew()
    while((Get-ScheduledTask -TaskName $task -TaskPath '\').State -in 'Running','Queued'){
        if($elapsed.Elapsed.TotalSeconds -ge 95){throw 'still active'}
        Start-Sleep -Milliseconds 500
    }
    $code=(Get-ScheduledTaskInfo -TaskName $task -TaskPath '\').LastTaskResult
    if($step -eq 'clean' -and ($code -ne 0 -or (Test-Path -LiteralPath (Join-Path $slot "$name\client")))){throw 'cleanup not verified'}
    Unregister-ScheduledTask -TaskName $task -TaskPath '\' -Confirm:$false
    if(Get-ScheduledTask -TaskName $task -TaskPath '\' -ErrorAction SilentlyContinue){throw 'task remains'}
    Write-Output "$name $step $code"
}
foreach($item in $base,$runner,$runs,$node,(Join-Path $runner 'windows-live.mjs'),(Join-Path $runner 'windows-clean.mjs')){
    Assert-LabPath $item
}
if($cfg.op -eq 'check' -or $cfg.op -eq 'start'){
    foreach($name in $names){Get-LabPrincipal $name | Out-Null}
    if(Test-Path -LiteralPath $slot){throw 'duplicate run'}
    if($cfg.op -eq 'check'){return}
    if(!$cfg.offline -and ($cfg.writerClock -isnot [string] -or $cfg.writerClock -cnotmatch '\A(?:0|-?[1-9][0-9]{0,14})\z')){throw 'verifier sample'}
    New-Item -ItemType Directory -Path $slot | Out-Null
    icacls.exe $slot /inheritance:r /grant:r '*S-1-5-18:(OI)(CI)(F)' '*S-1-5-32-544:(OI)(CI)(F)' '*S-1-5-32-545:(OI)(CI)(RX)' | Out-Null
    if($LASTEXITCODE){throw 'slot acl'}
    Write-LabFile 'slot.json' ($cfg.slot | ConvertTo-Json -Depth 6 -Compress)
    if(!$cfg.offline){Write-LabFile 'verifier-ms' $cfg.writerClock}
    foreach($name in $names){
        $out=Join-Path $slot $name
        $user=Get-LocalUser -Name $name
        New-Item -ItemType Directory -Path $out | Out-Null
        icacls.exe $out /inheritance:r /grant:r '*S-1-5-18:(OI)(CI)(F)' '*S-1-5-32-544:(OI)(CI)(F)' ('*'+$user.SID.Value+':(OI)(CI)(M)') | Out-Null
        if($LASTEXITCODE){throw 'acl'}
    }
    foreach($name in $names){Invoke-LabStep $name 'live'}
    return
}
Assert-LabPath $slot
if($cfg.op -eq 'cancel-install'){
    # 从未交付服务端证书时才允许取消。在两个账号都通过校验后再停止等待任务。
    foreach($file in 'server.part','server.pem','retired.json'){
        if(Test-Path -LiteralPath (Join-Path $slot $file)){throw 'already connected or collected'}
    }
    $installed=@()
    foreach($name in $names){
        $out=Join-Path $slot $name
        $progress=Join-Path $out 'progress.json'
        Assert-LabPath $out
        Assert-LabPath $progress
        if((Get-Item -LiteralPath $progress).Length -gt 400){throw 'progress size'}
        $p=Get-Content -LiteralPath $progress -Raw | ConvertFrom-Json
        if($p.run -cne $run -or $p.build -cne $cfg.build -or $p.round -ne $cfg.round -or ('nm-lab-'+$p.key) -cne $name){throw 'wrong lease'}
        $task='NM348-'+$run+'-'+$name+'-live'
        $job=Get-ScheduledTask -TaskName $task -TaskPath '\'
        $line='windows-live.mjs '+$run+' '+$name+' '+$cfg.build+' '+$cfg.round
        if($cfg.offline){$line+=' --offline'}
        if($cfg.creative){$line+=' --workbench'}
        if($job.Actions.Count -ne 1 -or $job.Actions[0].Execute -ne $node -or $job.Actions[0].Arguments -cne $line){throw 'task owner'}
        if($p.stage -in 'waiting','failed-waiting','offline-done'){
            Get-LabPrincipal $name | Out-Null
            $client=Join-Path $out 'client'
            $registration=Join-Path $client 'narrative-maestro.json'
            Assert-LabPath $client
            Assert-LabPath $registration
            if((Get-Item -LiteralPath $registration).Length -gt 65536){throw 'registration size'}
            $reg=Get-Content -LiteralPath $registration -Raw | ConvertFrom-Json
            if($null -ne $reg.entry.target -or @(Get-ChildItem -LiteralPath $client -Force).Count -ne 2){throw 'not offline'}
            $installed+=$name
        }elseif($p.stage -cnotmatch '^failed-(install|window|initial|directory|preview|dialog|plan|set-path|read-path|inspect(-pattern|-click)?)(-timeout|-gone|-disabled|-invalid|-com|-access)?$' -or
            (Test-Path -LiteralPath (Join-Path $out 'client')) -or $job.State -ne 'Ready'){throw 'ambiguous installation'}
    }
    foreach($name in $names){
        $task='NM348-'+$run+'-'+$name+'-live'
        if((Get-ScheduledTask -TaskName $task -TaskPath '\').State -eq 'Running'){
            if($name -notin $installed){throw 'unexpected running task'}
            Stop-ScheduledTask -TaskName $task -TaskPath '\'
        }
        Complete-LabStep $name 'live'
    }
    if($installed.Count){
        Write-LabFile 'retired.json' (@{run=$run;build=$cfg.build;round=$cfg.round;devices=@()} | ConvertTo-Json -Depth 5 -Compress)
        foreach($name in $installed){Invoke-LabStep $name 'clean'}
        Start-Sleep -Seconds 2
        foreach($name in $installed){Complete-LabStep $name 'clean'}
    }
    foreach($name in $names){
        if(Test-Path -LiteralPath (Join-Path $slot "$name\client")){throw 'client remains'}
    }
    Write-Output 'UNPAIRED CLEAN'
    return
}
if($cfg.op -eq 'deliver'){
    Write-LabFile 'server.part' $cfg.cert
    [IO.File]::Move((Join-Path $slot 'server.part'),(Join-Path $slot 'server.pem'))
    return
}
if($cfg.op -eq 'collect'){
    foreach($name in $names){Get-LabPrincipal $name | Out-Null}
    if(!$cfg.legacy){foreach($name in $names){Complete-LabStep $name 'live'}}
    Write-LabFile 'retired.json' ($cfg.retired | ConvertTo-Json -Depth 5 -Compress)
    foreach($name in $names){Invoke-LabStep $name 'clean'}
    Start-Sleep -Seconds 2
    foreach($name in $names){Complete-LabStep $name 'clean'}
    return
}
if($cfg.op -ne 'status'){throw 'operation'}
foreach($name in $names){
    $out=Join-Path $slot $name
    Assert-LabPath $out
    $file=Join-Path $out 'progress.json'
    $stage='starting'
    if(Test-Path -LiteralPath $file){
        Assert-LabPath $file
        if((Get-Item -LiteralPath $file).Length -gt 400){throw 'progress size'}
        $p=Get-Content -LiteralPath $file -Raw | ConvertFrom-Json
        if($p.run -cne $run -or $p.build -cne $cfg.build -or $p.round -ne $cfg.round -or ('nm-lab-'+$p.key) -cne $name -or $p.stage -cnotmatch '^[a-z0-9-]{1,48}$'){throw 'progress invalid'}
        $stage=$p.stage
    }
    $pub=''
    if($stage -eq 'waiting'){
        $file=Join-Path $out 'client.pem'
        Assert-LabPath $file
        if((Get-Item -LiteralPath $file).Length -gt 4096){throw 'certificate size'}
        $pub=[IO.File]::ReadAllText($file)
        if($pub -cnotmatch '\A-----BEGIN CERTIFICATE-----\n[A-Za-z0-9+/=\n]+\n-----END CERTIFICATE-----\z'){throw 'certificate'}
    }
    @{name=$name;stage=$stage;cert=$pub} | ConvertTo-Json -Compress
}
