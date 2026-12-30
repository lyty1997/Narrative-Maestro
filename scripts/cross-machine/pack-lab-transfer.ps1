# 作者：lyty1997（Vincent-lu）
# GitHub：https://github.com/lyty1997
# 文件摘要：由控制端将本次公开的 SSH 入口和公钥摘要编入 168 的本机准入程序。仅产出文件。
param(
    [Parameter(Mandatory=$true)][string]$OutDir,
    [Parameter(Mandatory=$true)][ValidatePattern('^[a-f0-9]{64}\z')][string]$ServerHash,
    [Parameter(Mandatory=$true)][ValidatePattern('^[a-f0-9]{64}\z')][string]$ConfigHash,
    [Parameter(Mandatory=$true)][ValidatePattern('^[a-f0-9]{64}\z')][string]$PublicHash,
    [Parameter(Mandatory=$true)][ValidatePattern('^[a-f0-9]{64}\z')][string]$MaintenanceHash,
    [Parameter(Mandatory=$true)][ValidatePattern('^[a-f0-9]{64}\z')][string]$TransferHash
)
$ErrorActionPreference='Stop'
if (!(Test-Path -LiteralPath $OutDir -PathType Container)) {throw 'missing output'}
$dest=Get-Item -LiteralPath $OutDir -Force
if(($dest.Attributes -band [IO.FileAttributes]::ReparsePoint) -or @(Get-ChildItem -LiteralPath $dest.FullName -Force).Count){throw 'expected a new physical directory'}
if(@($ServerHash,$ConfigHash,$PublicHash,$MaintenanceHash,$TransferHash | Sort-Object -Unique).Count -ne 5){throw 'distinct digests required'}
$pins=Join-Path $dest.FullName 'LabTransferPins.cs'
$program=Join-Path $dest.FullName 'NM348Transfer.exe'
$source=Join-Path $PSScriptRoot 'LabTransfer.cs'
$compiler=Join-Path $env:SystemRoot 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
$defs=@"
internal static class LabTransferPins {
    internal const string Server = "$($ServerHash.ToLowerInvariant())";
    internal const string Original = "$($ConfigHash.ToLowerInvariant())";
    internal const string Public = "$($PublicHash.ToLowerInvariant())";
    internal const string Maintenance = "$($MaintenanceHash.ToLowerInvariant())";
    internal const string Transfer = "$($TransferHash.ToLowerInvariant())";
}
"@
[IO.File]::WriteAllText($pins,$defs,[Text.Encoding]::ASCII)
& $compiler /nologo /noconfig /platform:x64 /codepage:65001 /warnaserror+ /reference:System.dll,System.Core.dll,System.Management.dll,System.ServiceProcess.dll,System.DirectoryServices.dll,System.DirectoryServices.AccountManagement.dll "/out:$program" $source $pins
if($LASTEXITCODE -ne 0){throw 'build failed'}
Get-FileHash -LiteralPath $program -Algorithm SHA256 | Select-Object -ExpandProperty Hash
