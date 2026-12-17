param(
  [string]$AppDir = "C:\Users\Yjx2008\Documents\deepseek-harness\default-workspace\app_test",
  [switch]$NoBundle = $true
)

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
$exe = Join-Path $root "src-tauri\target\release\satellite-observer.exe"
$stamp = Get-Date -Format "yyyyMMdd_HHmmss"
$backup = Join-Path $AppDir "backup_$stamp"

if (!(Test-Path $AppDir)) { throw "AppDir 不存在: $AppDir" }
if (!(Get-Command cargo -ErrorAction SilentlyContinue)) { throw "缺少 cargo/rustc，请先安装 Rust stable（MSVC）。" }

New-Item -ItemType Directory -Force -Path $backup | Out-Null
if (Test-Path (Join-Path $AppDir "satellite-observer.exe")) {
  Copy-Item (Join-Path $AppDir "satellite-observer.exe") $backup -Force
}
if (Test-Path (Join-Path $AppDir "sidecar")) {
  Copy-Item (Join-Path $AppDir "sidecar") (Join-Path $backup "sidecar") -Recurse -Force
}

Push-Location $root
try {
  pnpm build
  if ($NoBundle) {
    pnpm tauri build --no-bundle
  } else {
    pnpm tauri build
  }
} finally {
  Pop-Location
}

if (!(Test-Path $exe)) { throw "构建产物不存在: $exe" }

Copy-Item $exe (Join-Path $AppDir "satellite-observer.exe") -Force
Write-Host "已更新 exe: $exe"
Write-Host "备份目录: $backup"
Get-FileHash (Join-Path $AppDir "satellite-observer.exe") -Algorithm SHA256
