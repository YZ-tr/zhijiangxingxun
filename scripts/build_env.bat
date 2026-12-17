@echo off
setlocal
set ROOT=C:\Users\Yjx2008\Documents\deepseek-harness\default-workspace\zhijiang_src\zhijiangxingxun-src-0.1.0-beta.24
set WS=C:\Users\Yjx2008\Documents\deepseek-harness\default-workspace
set RUSTUP_HOME=%WS%\.rustup_ws
set CARGO_HOME=%WS%\.cargo_ws
set RUSTC=%RUSTUP_HOME%\toolchains\stable-x86_64-pc-windows-msvc\bin\rustc.exe
set NODE_DIR=C:\Users\Yjx2008\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin
set PNPM_MJS=C:\Users\Yjx2008\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\pnpm\bin\pnpm.mjs
set VCVARS=D:\Users\Yjx2008\Desktop\build tool\self\VC\Auxiliary\Build\vcvars64.bat
call "%VCVARS%" >nul
if errorlevel 1 exit /b 1
set PATH=%PATH%;%RUSTUP_HOME%\toolchains\stable-x86_64-pc-windows-msvc\bin;%NODE_DIR%;%ROOT%\bin
echo RUSTC=%RUSTC%
"%RUSTC%" -vV
"%NODE_DIR%\node.exe" "%PNPM_MJS%" -v
cd /d "%ROOT%"
"%NODE_DIR%\node.exe" "%PNPM_MJS%" install --shamefully-hoist
if errorlevel 1 exit /b 1
"%NODE_DIR%\node.exe" "%PNPM_MJS%" build
if errorlevel 1 exit /b 1
"%NODE_DIR%\node.exe" "%PNPM_MJS%" tauri build --no-bundle
exit /b %errorlevel%
