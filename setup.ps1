#requires -Version 5.1
<#
语雀桌面端 MCP · 一键安装与自检

特点：
  1. 不依赖本机 PATH 里的 Node.js 版本；找不到兼容版本时会自动下载便携版到 runtime\node。
  2. 不写死任何机器路径，全部按脚本所在目录推导。
  3. 安装完成后生成 mcp-config.json，可直接粘贴到任意 MCP 客户端。

用法：
  powershell -ExecutionPolicy Bypass -File .\setup.ps1
  powershell -ExecutionPolicy Bypass -File .\setup.ps1 -Portable
  powershell -ExecutionPolicy Bypass -File .\setup.ps1 -NoDownload -SkipCheck
#>
[CmdletBinding()]
param(
    # 指定一个已安装的 node.exe；优先级最高
    [string]$NodePath = "",

    # 强制使用/生成 runtime\node 下的便携运行时
    [switch]$Portable,

    # 忽略本机已有 Node，强制下载官方便携版到 runtime\node
    [switch]$DownloadNode,

    # 允许离线：找不到兼容 Node 时直接报错，不下载
    [switch]$NoDownload,

    # 跳过读取语雀登录态的自检
    [switch]$SkipCheck,

    # 重新安装依赖
    [switch]$Force
)

$ErrorActionPreference = "Stop"
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$root = $PSScriptRoot
if (-not $root) { $root = Split-Path -Parent $MyInvocation.MyCommand.Path }
Set-Location $root

$MinMajor = 22
$MinMinor = 5
$PortableNodeVersion = "24.11.0"

function Write-Step { param([string]$Text) Write-Host ("`n== " + $Text + " ==") -ForegroundColor Cyan }
function Write-Ok { param([string]$Text) Write-Host ("OK   " + $Text) -ForegroundColor Green }
function Write-Warn { param([string]$Text) Write-Host ("WARN " + $Text) -ForegroundColor Yellow }

function Get-NodeVersion {
    param([string]$Exe)
    try {
        $raw = & $Exe -p "process.versions.node" 2>$null
        if ($LASTEXITCODE -ne 0 -or -not $raw) { return $null }
        return [version](($raw | Select-Object -First 1).Trim())
    } catch {
        return $null
    }
}

function Test-CompatibleNode {
    param([string]$Exe)
    if (-not $Exe -or -not (Test-Path -LiteralPath $Exe)) { return $false }
    $v = Get-NodeVersion $Exe
    if (-not $v) { return $false }
    if ($v.Major -gt $MinMajor) { return $true }
    if ($v.Major -eq $MinMajor -and $v.Minor -ge $MinMinor) { return $true }
    return $false
}

function Get-SystemProxy {
    $settings = Get-ItemProperty 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Internet Settings' -ErrorAction SilentlyContinue
    if (-not $settings -or -not $settings.ProxyEnable) { return "" }
    $server = [string]$settings.ProxyServer
    if (-not $server) { return "" }
    if ($server -match ';') { return "" }
    return $server
}

function Install-PortableNode {
    param([string]$TargetDir)

    $arch = "x64"
    if ($env:PROCESSOR_ARCHITECTURE -eq "ARM64") { $arch = "arm64" }
    $name = "node-v$PortableNodeVersion-win-$arch"
    $url = "https://nodejs.org/dist/v$PortableNodeVersion/$name.zip"
    $zip = Join-Path $env:TEMP ($name + ".zip")
    $extract = Join-Path $env:TEMP ($name + "-extract")

    Write-Host ("Downloading " + $url)
    Remove-Item $zip, $extract -Recurse -Force -ErrorAction SilentlyContinue

    $downloaded = $false
    try {
        Invoke-WebRequest -Uri $url -OutFile $zip -UseBasicParsing
        $downloaded = $true
    } catch {
        Write-Warn ("Invoke-WebRequest failed: " + $_.Exception.Message)
    }

    if (-not $downloaded) {
        $curl = (Get-Command curl.exe -ErrorAction SilentlyContinue).Source
        if (-not $curl) { throw "Download failed and curl.exe is not available." }
        $proxy = Get-SystemProxy
        $curlArgs = @("-L", "--fail", "--retry", "2", "--max-time", "900", "-o", $zip, $url)
        if ($proxy) { $curlArgs = @("--proxy", ("http://" + $proxy)) + $curlArgs }
        & $curl @curlArgs
        if ($LASTEXITCODE -ne 0) { throw "curl download failed (exit $LASTEXITCODE)." }
    }

    Expand-Archive -LiteralPath $zip -DestinationPath $extract -Force
    $inner = Join-Path $extract $name
    if (-not (Test-Path (Join-Path $inner "node.exe"))) {
        throw "Unexpected Node.js archive layout: $inner"
    }

    New-Item -ItemType Directory -Force -Path (Split-Path -Parent $TargetDir) | Out-Null
    if (Test-Path $TargetDir) { Remove-Item $TargetDir -Recurse -Force }
    Move-Item -LiteralPath $inner -Destination $TargetDir
    Remove-Item $zip, $extract -Recurse -Force -ErrorAction SilentlyContinue
}

Write-Step "1/4 Locating a compatible Node.js (>= $MinMajor.$MinMinor)"

$candidates = New-Object System.Collections.Generic.List[string]
if ($NodePath) { $candidates.Add($NodePath) }
if ($env:YUQUE_NODE) { $candidates.Add($env:YUQUE_NODE) }
$candidates.Add((Join-Path $root "runtime\node\node.exe"))
$candidates.Add((Join-Path $root "runtime\node.exe"))

$pathNode = (Get-Command node.exe -ErrorAction SilentlyContinue).Source
if ($pathNode) { $candidates.Add($pathNode) }

$bundledRoot = Join-Path $env:APPDATA "AionUi\aionui\runtime\node"
if (Test-Path $bundledRoot) {
    Get-ChildItem $bundledRoot -Directory -Filter "node-*" -ErrorAction SilentlyContinue |
        Sort-Object Name -Descending |
        ForEach-Object { $candidates.Add((Join-Path $_.FullName "node.exe")) }
}

$candidates.Add((Join-Path $env:ProgramFiles "nodejs\node.exe"))
$candidates.Add((Join-Path $env:LOCALAPPDATA "Programs\nodejs\node.exe"))
$candidates.Add((Join-Path $env:USERPROFILE ".volta\bin\node.exe"))

$nodeExe = $null
foreach ($candidate in $candidates) {
    if (Test-CompatibleNode $candidate) {
        $nodeExe = (Resolve-Path -LiteralPath $candidate).Path
        break
    }
}

if ($pathNode -and -not (Test-CompatibleNode $pathNode)) {
    $pathVersion = Get-NodeVersion $pathNode
    Write-Warn ("PATH node is $pathVersion ($pathNode); need >= $MinMajor.$MinMinor, ignored.")
}

$portableDir = Join-Path $root "runtime\node"
$portableExe = Join-Path $portableDir "node.exe"
$npmFromNode = ""

if ($DownloadNode) {
    if ($NoDownload) { throw "-DownloadNode and -NoDownload cannot be used together." }
    Install-PortableNode -TargetDir $portableDir
    if (-not (Test-CompatibleNode $portableExe)) { throw "Portable Node.js installation failed." }
    $nodeExe = $portableExe
    Write-Ok ("downloaded portable runtime to " + $nodeExe)
} elseif ($Portable -or -not $nodeExe) {
    if (Test-CompatibleNode $portableExe) {
        $nodeExe = $portableExe
        Write-Ok ("portable runtime: " + $nodeExe)
    } elseif ($nodeExe) {
        # Remember the source npm before switching to the copied node.exe.
        $npmFromNode = Join-Path (Split-Path -Parent $nodeExe) "npm.cmd"
        New-Item -ItemType Directory -Force -Path $portableDir | Out-Null
        Copy-Item -LiteralPath $nodeExe -Destination $portableExe -Force
        $nodeExe = $portableExe
        Write-Ok ("copied portable runtime to " + $nodeExe)
    } elseif (-not $NoDownload) {
        Install-PortableNode -TargetDir $portableDir
        if (-not (Test-CompatibleNode $portableExe)) { throw "Portable Node.js installation failed." }
        $nodeExe = $portableExe
        Write-Ok ("downloaded portable runtime to " + $nodeExe)
    } else {
        throw "No compatible Node.js (>= $MinMajor.$MinMinor) found and -NoDownload was specified."
    }
}

$nodeVersion = Get-NodeVersion $nodeExe
Write-Ok ("Node.js $nodeVersion -> $nodeExe")

Write-Step "2/4 Installing dependencies"
$sdkPath = Join-Path $root "node_modules\@modelcontextprotocol\sdk"
if ((Test-Path $sdkPath) -and -not $Force) {
    Write-Ok "node_modules already present"
} else {
    $npmCmd = ""
    if ($npmFromNode -and (Test-Path $npmFromNode)) {
        $npmCmd = $npmFromNode
    }
    if (-not $npmCmd) {
        $npmCmd = Join-Path (Split-Path -Parent $nodeExe) "npm.cmd"
    }
    if (-not (Test-Path $npmCmd)) {
        $npmCmd = (Get-Command npm.cmd -ErrorAction SilentlyContinue).Source
    }
    if (-not $npmCmd) {
        throw "npm was not found. Re-run without -NoDownload, or install dependencies manually (npm install)."
    }
    $proxy = Get-SystemProxy
    if (-not $env:HTTPS_PROXY -and $proxy) {
        $env:HTTPS_PROXY = "http://$proxy"
        $env:HTTP_PROXY = "http://$proxy"
        Write-Host ("Using proxy " + $env:HTTPS_PROXY)
    }
    & $npmCmd install --omit=dev --no-audit --no-fund
    if ($LASTEXITCODE -ne 0) { throw "npm install failed (exit $LASTEXITCODE)." }
    Write-Ok "dependencies installed"
}

Write-Step "3/4 Generating mcp-config.json"
$entry = Join-Path $root "src\index.js"
$jsonCommand = $nodeExe.Replace('\', '\\')
$jsonEntry = $entry.Replace('\', '\\')
$json = @(
    '{'
    '  "mcpServers": {'
    '    "yuque": {'
    '      "command": "' + $jsonCommand + '",'
    '      "args": ['
    '        "' + $jsonEntry + '"'
    '      ]'
    '    }'
    '  }'
    '}'
) -join "`n"
$json += "`n"
$configPath = Join-Path $root "mcp-config.json"
[System.IO.File]::WriteAllText($configPath, $json, (New-Object System.Text.UTF8Encoding($false)))
Write-Ok $configPath
Write-Host $json

if (-not $SkipCheck) {
    Write-Step "4/4 Self-check (reads the Yuque desktop session)"
    & $nodeExe (Join-Path $root "src\cli.js") check
    if ($LASTEXITCODE -ne 0) {
        Write-Warn "Self-check failed. Make sure the Yuque desktop client is installed and signed in."
        exit 1
    }
}

Write-Step "Done"
Write-Host "Paste mcp-config.json into your MCP client."
Write-Host ("  command: " + $nodeExe)
Write-Host ("  args:    " + $entry)
Write-Host ""
Write-Host "Portable: copy the whole folder (runtime\ + node_modules\ + src\) to another Windows machine,"
Write-Host "then run setup.ps1 there once. No global Node.js installation is required."
