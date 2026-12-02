@echo off
setlocal
chcp 65001 >nul
pushd "%~dp0" || goto :failed
if not exist "node_modules\electron\dist\electron.exe" goto :missing
if not exist "dist\main\index.cjs" goto :missing
if not exist "dist\renderer\index.html" goto :missing
if not exist "dist\preload\preload.cjs" goto :missing
set "ELECTRON_RUN_AS_NODE="
set "VITE_DEV_SERVER_URL="
set "MOTRIX_USER_DATA="
set "MOTRIX_RPC_PORT="
set "MOTRIX_DEFAULT_SAVE_DIR="
set "NODE_ENV=development"
start "MyDownloader" "node_modules\electron\dist\electron.exe" .
if errorlevel 1 goto :failed
popd
exit /b 0

:missing
echo 找不到已构建的 MyDownloader 开发文件。请先在原项目目录完成开发构建。
popd
pause
exit /b 1

:failed
echo MyDownloader 未能启动。请检查项目路径和开发环境。
pause
exit /b 1
