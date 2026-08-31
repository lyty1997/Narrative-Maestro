<#
作者：lyty1997（Vincent-lu）
GitHub：https://github.com/lyty1997
文件摘要：提取并编译 Markdown 中的 PlantUML 图，验证产物可生成。
#>

<#
.SYNOPSIS
Extract and compile PlantUML blocks from a Markdown file.

.DESCRIPTION
This script finds fenced ```plantuml blocks in a Markdown file, writes each
diagram to an individual .puml file, invokes PlantUML through java -jar, and
checks that the generated image files are non-empty.

It is intentionally self-contained so Codex can use it before code/document
changes are considered complete.

.EXAMPLE
powershell -ExecutionPolicy Bypass -File scripts/compile-plantuml.ps1 docs/backend/data/data-model.md

.EXAMPLE
$env:PUML_JAR = "C:\tools\plantuml.jar"
powershell -ExecutionPolicy Bypass -File scripts/compile-plantuml.ps1 docs/backend/data/data-model.md -Format svg
#>

[CmdletBinding()]
param(
    [Parameter(Mandatory = $true, Position = 0)]
    [string]$MarkdownPath,

    [Parameter()]
    [string]$OutDir,

    [Parameter()]
    [string]$JarPath,

    [Parameter()]
    [ValidateSet("png", "svg")]
    [string]$Format = "png",

    [Parameter()]
    [switch]$ExtractOnly
)

$ErrorActionPreference = "Stop"
$OutputEncoding = [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new()

function Exit-WithError {
    param([string]$Message)

    [Console]::Error.WriteLine($Message)
    exit 1
}

function Resolve-PlantUmlJar {
    param([string]$ExplicitPath)

    $candidates = @()
    if (-not [string]::IsNullOrWhiteSpace($ExplicitPath)) {
        $candidates += $ExplicitPath
    }
    if (-not [string]::IsNullOrWhiteSpace($env:PUML_JAR)) {
        $candidates += $env:PUML_JAR
    }
    if (-not [string]::IsNullOrWhiteSpace($env:PLANTUML_JAR)) {
        $candidates += $env:PLANTUML_JAR
    }

    $scriptRoot = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot "..")).Path
    $workingRoot = (Resolve-Path -LiteralPath ".").Path
    $candidates += @(
        (Join-Path $workingRoot "tools\plantuml.jar"),
        (Join-Path $workingRoot "tools\plantuml-1.2026.1.jar"),
        (Join-Path $scriptRoot "tools\plantuml.jar"),
        (Join-Path $scriptRoot "tools\plantuml-1.2026.1.jar"),
        "C:\ProgramData\chocolatey\lib\plantuml\tools\plantuml.jar",
        "C:\tools\plantuml.jar",
        "C:\Users\Administrator\tools\plantuml.jar",
        "/home/lyty/work/envcfg/plantuml-1.2026.1.jar"
    )

    $chocoRoot = "C:\ProgramData\chocolatey\lib"
    if (Test-Path -LiteralPath $chocoRoot -PathType Container) {
        $chocoJars = Get-ChildItem -LiteralPath $chocoRoot -Recurse -Filter "plantuml*.jar" -ErrorAction SilentlyContinue |
            Select-Object -ExpandProperty FullName
        $candidates += $chocoJars
    }

    foreach ($candidate in $candidates) {
        if (Test-Path -LiteralPath $candidate -PathType Leaf) {
            return (Resolve-Path -LiteralPath $candidate).Path
        }
    }

    Exit-WithError @"
PlantUML jar not found.

Provide one of:
- -JarPath C:\path\to\plantuml.jar
- `$env:PUML_JAR = "C:\path\to\plantuml.jar"
- tools\plantuml.jar under the repository root
"@
}

function Get-OutputExtension {
    param([string]$DiagramFormat)

    if ($DiagramFormat -eq "svg") {
        return ".svg"
    }
    return ".png"
}

if (-not (Test-Path -LiteralPath $MarkdownPath -PathType Leaf)) {
    Exit-WithError "Markdown file not found: $MarkdownPath"
}

$resolvedMarkdown = (Resolve-Path -LiteralPath $MarkdownPath).Path
$markdownItem = Get-Item -LiteralPath $resolvedMarkdown

if ([string]::IsNullOrWhiteSpace($OutDir)) {
    $safeName = [IO.Path]::GetFileNameWithoutExtension($markdownItem.Name)
    $OutDir = Join-Path $markdownItem.DirectoryName ".plantuml\$safeName"
}

New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
$resolvedOutDir = (Resolve-Path -LiteralPath $OutDir).Path

$markdown = Get-Content -LiteralPath $resolvedMarkdown -Raw -Encoding UTF8
$pattern = '(?ms)```plantuml\s*\r?\n(?<body>.*?)\r?\n```'
$matches = [regex]::Matches($markdown, $pattern)

if ($matches.Count -eq 0) {
    Write-Host "No plantuml fenced blocks found in $resolvedMarkdown"
    exit 0
}

Write-Host "Found $($matches.Count) PlantUML block(s) in $resolvedMarkdown"
Write-Host "Output directory: $resolvedOutDir"

$diagramFiles = @()
for ($i = 0; $i -lt $matches.Count; $i++) {
    $body = $matches[$i].Groups["body"].Value.Trim()

    # Allow blocks without explicit @startuml/@enduml; wrap them before compiling.
    if ($body -notmatch "(?m)^\s*@start") {
        $body = "@startuml`n$body`n@enduml"
    }

    $name = "g{0:D2}.puml" -f ($i + 1)
    $path = Join-Path $resolvedOutDir $name
    Set-Content -LiteralPath $path -Value $body -Encoding UTF8
    $diagramFiles += $path
    Write-Host "Extracted: $name"
}

if ($ExtractOnly) {
    Write-Host "ExtractOnly enabled; skipped PlantUML compilation."
    exit 0
}

$java = Get-Command java -ErrorAction SilentlyContinue
if ($null -eq $java) {
    Exit-WithError "java was not found on PATH. Install Java or add it to PATH before compiling PlantUML."
}

$resolvedJar = Resolve-PlantUmlJar -ExplicitPath $JarPath
Write-Host "Using PlantUML jar: $resolvedJar"

$outputExtension = Get-OutputExtension -DiagramFormat $Format
$failures = @()

foreach ($diagramPath in $diagramFiles) {
    $diagramName = Split-Path -Leaf $diagramPath
    $expectedOutput = [IO.Path]::ChangeExtension($diagramPath, $outputExtension)

    if (Test-Path -LiteralPath $expectedOutput) {
        Remove-Item -LiteralPath $expectedOutput -Force
    }

    Write-Host "Compiling: $diagramName"
    Push-Location $resolvedOutDir
    try {
        $output = & java -jar $resolvedJar --stop-on-error "--$Format" $diagramName 2>&1
        $exitCode = $LASTEXITCODE
    }
    finally {
        Pop-Location
    }

    if ($exitCode -ne 0) {
        $failures += "FAIL $diagramName`n$output"
        continue
    }

    if (-not (Test-Path -LiteralPath $expectedOutput -PathType Leaf)) {
        $failures += "FAIL $diagramName`nPlantUML exited 0, but output file was not created: $expectedOutput"
        continue
    }

    $outputItem = Get-Item -LiteralPath $expectedOutput
    if ($outputItem.Length -le 0) {
        $failures += "FAIL $diagramName`nOutput file is empty: $expectedOutput"
        continue
    }

    Write-Host ("OK {0} -> {1} ({2} bytes)" -f $diagramName, $outputItem.Name, $outputItem.Length)
}

if ($failures.Count -gt 0) {
    Exit-WithError ($failures -join "`n`n")
}

Write-Host "All PlantUML diagrams compiled successfully."
