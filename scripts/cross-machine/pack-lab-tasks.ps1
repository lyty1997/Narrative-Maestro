# 作者：lyty1997（Vincent-lu）
# GitHub：https://github.com/lyty1997
# 文件摘要：在独立输出目录编译两份 Windows 本机组件，核对错误调用均拒绝，不注册或启动任务。
param([Parameter(Mandatory=$true)][string]$Destination)
$ErrorActionPreference='Stop'
if (!$IsWindows -and $PSVersionTable.PSEdition -ne 'Desktop'){throw 'Windows required'}
if (![Environment]::Is64BitProcess -or [IO.Path]::GetFullPath($Destination) -cne $Destination -or (Test-Path -LiteralPath $Destination)){throw 'new absolute output path required'}
$null=New-Item -ItemType Directory -Path $Destination
$compiler='C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe'
foreach($entry in @(
    @{Src='LabWorker.cs';Name='NM348Worker.exe';Expected=30},
    @{Src='LabDesktopIdentity.cs';Name='NM348Identity.exe';Expected=1}
)){
    $exe=Join-Path $Destination $entry.Name
    $source=Join-Path $PSScriptRoot $entry.Src
    & $compiler /nologo /noconfig /platform:x64 /codepage:65001 /warnaserror+ /reference:System.dll,System.Core.dll,System.Management.dll "/out:$exe" $source
    if($LASTEXITCODE -ne 0){throw 'compile failed'}
    & $exe invalid-argument | Out-Null
    if($LASTEXITCODE -ne $entry.Expected){throw 'unexpected argument accepted'}
    Write-Output ($entry.Name+' SHA256 '+(Get-FileHash -LiteralPath $exe).Hash.ToLowerInvariant())
}
exit 0
