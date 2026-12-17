<#
.SYNOPSIS
  生成 Tauri 侧车运行时 sidecar/python（便携 CPython + numpy/skyfield/sgp4/jplephem/openpyxl）。

.DESCRIPTION
  安装包里不再依赖用户机器上的 Python。本脚本产出一个自包含的运行时目录，
  tauri.conf.json 的 bundle.resources 会把它整目录带进安装包。

  产物：<repo>/sidecar/python/
    python.exe / python314.dll / python314.zip / *_pyd ...
    Lib/site-packages/{numpy, numpy.libs, skyfield, sgp4, jplephem, certifi, openpyxl, et_xmlfile}

  该目录已被 .gitignore 排除，不需要提交；构建安装包前跑一次即可。

.PARAMETER Force
  已存在也重建。

.PARAMETER VenvPath
  从一个已有的 venv 复制 site-packages。默认依次尝试：
    $env:PLANNER_PYTHON 的上级目录、<repo>/../../../final/final-codes/.venv、<repo>/sidecar/.venv

.PARAMETER PythonVersion
  便携 CPython 版本，默认 3.14.7（必须与 venv 的解释器版本一致，numpy 的 C 扩展才兼容）。

.EXAMPLE
  pwsh -File scripts/prepare-engine-runtime.ps1
#>
param(
  [switch]$Force,
  [string]$VenvPath = "",
  [string]$PythonVersion = "3.14.7"
)

$ErrorActionPreference = "Stop"
$repo = Split-Path -Parent $PSScriptRoot
$dest = Join-Path $repo "sidecar\python"

if ((Test-Path -LiteralPath $dest) -and -not $Force) {
  Write-Host "已存在 $dest （用 -Force 重建）"
  exit 0
}

# ---------- 1. 找出 site-packages 来源 ----------
function Get-SitePackages([string]$venv) {
  if ([string]::IsNullOrWhiteSpace($venv)) { return $null }
  foreach ($p in @(
      (Join-Path $venv "Lib\site-packages"),
      (Join-Path $venv "lib\site-packages"))) {
    if (Test-Path -LiteralPath (Join-Path $p "numpy")) { return $p }
  }
  return $null
}

$candidates = @()
if ($VenvPath) { $candidates += $VenvPath }
if ($env:PLANNER_PYTHON) { $candidates += (Split-Path -Parent (Split-Path -Parent $env:PLANNER_PYTHON)) }
$candidates += (Join-Path $repo "..\..\..\final\final-codes\.venv")
$candidates += (Join-Path $repo "sidecar\.venv")

$sitePackages = $null
foreach ($candidate in $candidates) {
  $resolved = Get-SitePackages $candidate
  if ($resolved) { $sitePackages = $resolved; Write-Host "site-packages：$resolved"; break }
}
if (-not $sitePackages) {
  throw "找不到带 numpy 的 venv。请用 -VenvPath 指定，或先建一个：python -m venv .venv && .venv\Scripts\pip install numpy skyfield sgp4 jplephem"
}

# ---------- 2. 取便携 CPython ----------
$zip = Join-Path $env:TEMP ("python-$PythonVersion-embed-amd64.zip")
if (-not (Test-Path -LiteralPath $zip)) {
  $urls = @(
    "https://mirrors.tuna.tsinghua.edu.cn/python/$PythonVersion/python-$PythonVersion-embed-amd64.zip",
    "https://www.python.org/ftp/python/$PythonVersion/python-$PythonVersion-embed-amd64.zip"
  )
  $ok = $false
  foreach ($url in $urls) {
    try {
      Write-Host "下载 $url"
      Invoke-WebRequest -Uri $url -OutFile $zip -TimeoutSec 120 -UseBasicParsing
      if ((Get-Item -LiteralPath $zip).Length -gt 5MB) { $ok = $true; break }
    } catch { Write-Host "  失败：$($_.Exception.Message)" }
  }
  if (-not $ok) { throw "下载便携 Python 失败，请手动把 python-$PythonVersion-embed-amd64.zip 放到 $zip" }
}

# ---------- 3. 组装 ----------
if (Test-Path -LiteralPath $dest) { Remove-Item -LiteralPath $dest -Recurse -Force }
New-Item -ItemType Directory -Path $dest -Force | Out-Null
Expand-Archive -LiteralPath $zip -DestinationPath $dest -Force

$libDest = Join-Path $dest "Lib\site-packages"
New-Item -ItemType Directory -Path $libDest -Force | Out-Null
foreach ($pkg in @("numpy", "numpy.libs", "skyfield", "sgp4", "jplephem", "certifi", "openpyxl", "et_xmlfile")) {
  $src = Join-Path $sitePackages $pkg
  if (Test-Path -LiteralPath $src) { Copy-Item -LiteralPath $src -Destination $libDest -Recurse -Force }
}

# 便携版默认只认 python314.zip 和当前目录，追加 site-packages 并启用 site
$pth = Join-Path $dest "python$($PythonVersion.Split('.')[0])$($PythonVersion.Split('.')[1])._pth"
if (-not (Test-Path -LiteralPath $pth)) {
  $pth = (Get-ChildItem -LiteralPath $dest -Filter "python*._pth" | Select-Object -First 1).FullName
}
@(
  "python$($PythonVersion.Split('.')[0])$($PythonVersion.Split('.')[1]).zip",
  ".",
  "Lib\site-packages",
  "import site"
) | Set-Content -LiteralPath $pth -Encoding ascii

# ---------- 4. 自检 ----------
$exe = Join-Path $dest "python.exe"
& $exe -c "import sys, sqlite3, numpy, skyfield, sgp4, jplephem, openpyxl; print('runtime ok', sys.version.split()[0], 'numpy', numpy.__version__, 'skyfield', skyfield.__version__)"
if ($LASTEXITCODE -ne 0) { throw "运行时自检失败" }

$stat = Get-ChildItem -LiteralPath $dest -Recurse -File -Force | Measure-Object Length -Sum
Write-Host ("完成：{0} 个文件，{1:N1} MB -> {2}" -f $stat.Count, ($stat.Sum / 1MB), $dest)
