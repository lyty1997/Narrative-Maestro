# 作者：lyty1997（Vincent-lu）
# GitHub：https://github.com/lyty1997
# 文件摘要：在临时目录构建固定核准程序，验证差分、回退与拒绝路径，不使用本机 SSH 文件或测试账号。
$ErrorActionPreference='Stop'
$dir = Join-Path ([IO.Path]::GetTempPath()) ('nm348-config-'+[guid]::NewGuid().ToString('N'))
$null = New-Item -ItemType Directory -Path $dir
$original=Join-Path $dir 'test.conf'
$server='5'*64
$public='3'*64
$exe=Join-Path $dir 'NM348Transfer.exe'
$changed=Join-Path $dir 'change.conf'
$saved=Join-Path $dir 'saved.conf'
$build=Join-Path $PSScriptRoot '..\..\scripts\cross-machine\pack-lab-transfer.ps1'
try {
    $initial=[Text.Encoding]::ASCII.GetBytes("PubkeyAuthentication yes"+[char]13+[char]10+"Match Group administrators"+[char]10+"    PermitTTY yes")
    $hash=[BitConverter]::ToString([Security.Cryptography.SHA256]::Create().ComputeHash($initial)).Replace('-','')
    $result = & $build -OutDir $dir -ServerHash $server -ConfigHash $hash -PublicHash $public -MaintenanceHash ('7'*64) -TransferHash ('9'*64)
    if($result -cne (Get-FileHash -LiteralPath $exe).Hash){throw 'assembly digest'}
    $assembly=[Reflection.Assembly]::Load([IO.File]::ReadAllBytes($exe))
    $method=$assembly.GetType('LabTransfer',$true).GetMethod('Candidate',[Reflection.BindingFlags]'Static,NonPublic')
    [IO.File]::WriteAllBytes($original,$initial)
    $argsForConfig=[object[]]::new(1)
    $argsForConfig[0]=$original.PSObject.BaseObject
    $bytes=$method.Invoke($null,$argsForConfig)
    $prefix=[Convert]::ToBase64String($bytes,0,$initial.Length)
    if($prefix -cne [Convert]::ToBase64String($initial)){throw 'base must be byte identical'}
    $lines=[Text.Encoding]::ASCII.GetString($bytes,$initial.Length,$bytes.Length-$initial.Length).Trim() -split '\r\n'
    $expected=@(
        'Match User nm-lab-transfer'
        'AllowUsers nm-lab-transfer@192.168.0.163'
        'AuthenticationMethods publickey'
        'PasswordAuthentication no'
        'PubkeyAuthentication yes'
        'DisableForwarding yes'
        'PermitTTY no'
        'PermitUserRC no'
        'AuthorizedKeysFile C:/ProgramData/ssh/nm348_transfer_authorized_keys'
        'ChrootDirectory C:/ProgramData/NarrativeMaestroLab/transfer'
        'ForceCommand internal-sftp -d / -p realpath,stat,lstat,opendir,readdir,fstat,open,read,write,close'
    )
    if(($expected -join '|') -cne (($lines | ForEach-Object {$_.Trim()}) -join '|')){throw 'unapproved directives'}
    [IO.File]::WriteAllBytes($changed,$bytes)
    [IO.File]::Replace($changed,$original,$saved)
    $blocked=$false
    try { $null=$method.Invoke($null,$argsForConfig) } catch [System.Management.Automation.MethodInvocationException] {
        $blocked=$_.Exception.GetBaseException() -is [InvalidOperationException]
    }
    if(!$blocked){throw 'changed base accepted'}
    [IO.File]::Replace($saved,$original,$changed)
    if((Get-FileHash -LiteralPath $original).Hash -cne $hash){throw 'base restoration'}
    $process=Start-Process -FilePath $exe -ArgumentList 'unknown' -WindowStyle Hidden -Wait -PassThru
    if($process.ExitCode -ne 1){throw 'unexpected action'}
    'PASS temporary SFTP profile, exact rollback, no duplicate and no arbitrary actions'
} finally {
    foreach($p in @($exe,$original,$saved,$changed,(Join-Path $dir 'LabTransferPins.cs'))) {
        if(Test-Path -LiteralPath $p -PathType Leaf){Remove-Item -LiteralPath $p}
    }
    [IO.Directory]::Delete($dir,$false)
}
