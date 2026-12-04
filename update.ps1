#requires -Version 5.1
<#
语雀桌面端 MCP · 增量更新器

双击 update.cmd 即可检查 GitHub 最新 Release：
  - 有新版本：询问 Y/N，确认后只覆盖应用文件；
  - 保留 runtime\、node_modules\、mcp-config.json，不需要重新下载完整便携包。

可选参数：
  -CheckOnly   只检查，不更新
  -Force       忽略版本比较，强制重新应用最新 Release
#>
[CmdletBinding()]
param(
    [switch]$CheckOnly,
    [switch]$Force,
    [switch]$Yes
)

$ErrorActionPreference = "Stop"
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$root = $PSScriptRoot
if (-not $root) { $root = Split-Path -Parent $MyInvocation.MyCommand.Path }

$repo = "4AM-Forever/yuque-desktop-mcp"
$apiUrl = "https://api.github.com/repos/$repo/releases/latest"
$headers = @{
    "User-Agent" = "yuque-mcp-updater"
    "Accept"     = "application/vnd.github+json"
}

function Write-Step { param([string]$Text) Write-Host ("`n== " + $Text + " ==") -ForegroundColor Cyan }
function Fail { param([string]$Text) Write-Host ("ERROR: " + $Text) -ForegroundColor Red; exit 1 }

function Get-SystemProxy {
    try {
        $settings = Get-ItemProperty 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Internet Settings' -ErrorAction SilentlyContinue
        if ($settings -and $settings.ProxyEnable -and $settings.ProxyServer -and $settings.ProxyServer -notmatch ';') {
            return [string]$settings.ProxyServer
        }
    } catch { }
    return ""
}

function Get-LatestRelease {
    try {
        return Invoke-RestMethod -Uri $apiUrl -Headers $headers -UseBasicParsing
    } catch {
        $curl = (Get-Command curl.exe -ErrorAction SilentlyContinue).Source
        if (-not $curl) { throw $_.Exception.Message }
        $proxy = Get-SystemProxy
        $curlArgs = @("-sSL", "--fail", "--max-time", "60", "-A", "yuque-mcp-updater", "-H", "Accept: application/vnd.github+json", $apiUrl)
        if ($proxy) { $curlArgs = @("--proxy", ("http://" + $proxy)) + $curlArgs }
        $json = & $curl @curlArgs
        if ($LASTEXITCODE -ne 0) { throw "无法访问 GitHub API" }
        return $json | ConvertFrom-Json
    }
}

function Invoke-Download {
    param([string]$Url, [string]$OutFile)
    try {
        Invoke-WebRequest -Uri $Url -OutFile $OutFile -UseBasicParsing -Headers $headers
        return
    } catch {
        $curl = (Get-Command curl.exe -ErrorAction SilentlyContinue).Source
        if (-not $curl) { throw $_.Exception.Message }
        $proxy = Get-SystemProxy
        $curlArgs = @("-L", "--fail", "--retry", "2", "--max-time", "900", "-A", "yuque-mcp-updater", "-o", $OutFile, $Url)
        if ($proxy) { $curlArgs = @("--proxy", ("http://" + $proxy)) + $curlArgs }
        & $curl @curlArgs
        if ($LASTEXITCODE -ne 0) { throw "下载失败（curl exit $LASTEXITCODE）" }
    }
}

$packageFile = Join-Path $root "package.json"
if (-not (Test-Path $packageFile)) { Fail "找不到 package.json：$root" }
$localVersion = (Get-Content $packageFile -Raw -Encoding UTF8 | ConvertFrom-Json).version

Write-Step "检查更新（当前 v$localVersion）"
$release = Get-LatestRelease
$latestTag = [string]$release.tag_name
$latestVersion = $latestTag.TrimStart("v")

try {
    $isNewer = ([version]$latestVersion -gt [version]$localVersion)
} catch {
    Fail "无法比较版本：本地 $localVersion，远端 $latestTag"
}

if (-not $isNewer -and -not $Force) {
    Write-Host "已经是最新版本 v$localVersion。" -ForegroundColor Green
    exit 0
}

if ($CheckOnly) {
    Write-Host "发现新版本：$latestTag（当前 v$localVersion）" -ForegroundColor Yellow
    exit 0
}

Write-Host "发现新版本：$latestTag（当前 v$localVersion）" -ForegroundColor Yellow
if (-not $Yes) {
    $answer = Read-Host "是否更新？[Y/N]"
    if ($answer -notmatch '^[Yy]') {
        Write-Host "已取消。"
        exit 0
    }
}

$tempRoot = Join-Path $env:TEMP ("yuque-mcp-update-" + $latestVersion)
$zipFile = "$tempRoot.zip"
Remove-Item $tempRoot, $zipFile -Recurse -Force -ErrorAction SilentlyContinue

Write-Step "下载 $latestTag"
Invoke-Download -Url $release.zipball_url -OutFile $zipFile

Write-Step "解压"
Expand-Archive -LiteralPath $zipFile -DestinationPath $tempRoot -Force
$sourceRoot = Get-ChildItem $tempRoot -Directory | Select-Object -First 1
if (-not $sourceRoot -or -not (Test-Path (Join-Path $sourceRoot.FullName "src\index.js"))) {
    Fail "下载包结构异常：未找到 src/index.js"
}

Write-Step "覆盖应用文件（保留 runtime / node_modules / mcp-config.json / dsh-bundle 配置）"
$dshYml = Join-Path $root "dsh-bundle\cordis.patch.yml"
$dshYmlSaved = $null
if (Test-Path $dshYml) {
    $dshYmlSaved = Get-Content -Raw -Encoding UTF8 $dshYml
}

$directories = @("src", "bin", "docs", "examples", "dsh-bundle")
foreach ($dir in $directories) {
    $from = Join-Path $sourceRoot.FullName $dir
    if (-not (Test-Path $from)) { continue }
    $to = Join-Path $root $dir
    if (-not (Test-Path $to)) { New-Item -ItemType Directory -Path $to | Out-Null }
    Copy-Item -Path (Join-Path $from "*") -Destination $to -Recurse -Force
}

# The repository ships a placeholder cordis.patch.yml. Never overwrite the
# machine-specific command/args that DSH is already using.
if ($null -ne $dshYmlSaved) {
    $dshDir = Join-Path $root "dsh-bundle"
    if (-not (Test-Path $dshDir)) { New-Item -ItemType Directory -Path $dshDir | Out-Null }
    [System.IO.File]::WriteAllText($dshYml, $dshYmlSaved, (New-Object System.Text.UTF8Encoding($false)))
}

$files = @(
    "setup.cmd", "setup.ps1", "README.md", "package.json", "package-lock.json",
    "LICENSE", "START-HERE.txt", ".gitignore", ".gitattributes"
)
foreach ($file in $files) {
    $from = Join-Path $sourceRoot.FullName $file
    if (Test-Path $from) {
        Copy-Item -LiteralPath $from -Destination (Join-Path $root $file) -Force
    }
}

# Refresh the updater itself. The running script is already in memory; if the
# file is briefly locked, keep the old copy (it only calls update.ps1).
foreach ($file in @("update.cmd", "update.ps1")) {
    $from = Join-Path $sourceRoot.FullName $file
    if (Test-Path $from) {
        try { Copy-Item -LiteralPath $from -Destination (Join-Path $root $file) -Force } catch { }
    }
}

Write-Step "刷新 mcp-config.json"
try {
    & (Join-Path $root "setup.cmd") -SkipCheck
} catch {
    Write-Host ("setup.cmd 执行失败：" + $_.Exception.Message) -ForegroundColor Yellow
}

Remove-Item $tempRoot, $zipFile -Recurse -Force -ErrorAction SilentlyContinue
Write-Host ("`n更新完成：v" + $latestVersion + "。请重启正在使用语雀 MCP 的客户端。") -ForegroundColor Green
