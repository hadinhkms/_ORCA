@echo off
setlocal EnableDelayedExpansion
cd /d "%~dp0"

if /i not "%~1"=="--run" (
    start "" wscript.exe "%~dp0start-dashboard-web.vbs" --open
    exit /b 0
)

set "NODE_BIN="
set "NODE_DIR="
for /d %%D in ("%~dp0out\runtimes\node-*") do (
    if exist "%%~fD\node.exe" (
        set "NODE_BIN=%%~fD\node.exe"
        set "NODE_DIR=%%~fD"
    )
)
if not defined NODE_BIN (
    if exist "%LOCALAPPDATA%\pnpm\bin\node.exe" (
        set "NODE_BIN=%LOCALAPPDATA%\pnpm\bin\node.exe"
        set "NODE_DIR=%LOCALAPPDATA%\pnpm\bin"
    ) else (
        set "NODE_BIN=node"
    )
)
if defined NODE_DIR set "PATH=%NODE_DIR%;%PATH%"
if exist "%APPDATA%\npm" set "PATH=%APPDATA%\npm;!PATH!"
if exist "%LOCALAPPDATA%\pnpm" set "PATH=%LOCALAPPDATA%\pnpm;!PATH!"

set "LOG_FILE=%~dp0start-dashboard-web.log"
set "EXIT_MARKER=%~dp0start-dashboard-web.exit.log"
if exist "%EXIT_MARKER%" del /f /q "%EXIT_MARKER%" >nul 2>&1

powershell -NoProfile -ExecutionPolicy Bypass -Command "$c = Get-NetTCPConnection -LocalPort 6769 -State Listen -ErrorAction SilentlyContinue; if ($c) { exit 0 } else { exit 1 }"
if not errorlevel 1 (
    exit /b 0
)

REM Avoid spawning a duplicate build/host if startup/build or electron-vite launcher is already running.
powershell -NoProfile -ExecutionPolicy Bypass -Command "$repo = [regex]::Escape('%~dp0'.TrimEnd('\')); $p = Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object { $_.Name -eq 'node.exe' -and $_.CommandLine -match $repo -and $_.CommandLine -match 'run-electron-vite-preview\.mjs|run-electron-vite-dev\.mjs|run-electron-vite-build\.mjs|run-vite-web-build\.mjs|ensure-native-runtime\.mjs|rebuild-native-deps\.mjs|build-workspace-packages\.mjs|build-cli\.mjs|build-mobile-web-app-bundle\.mjs|vite\.web\.config\.ts' }; if ($p) { exit 0 } else { exit 1 }"
if not errorlevel 1 (
    exit /b 0
)

REM If the primary log is still locked by a dying process, fall back so startup never fails silently.
(type nul > "%LOG_FILE%") 2>nul
if errorlevel 1 (
    set "LOG_FILE=%~dp0start-dashboard-web-fallback.log"
    (type nul > "!LOG_FILE!") 2>nul
)

set "REPO_ROOT=%~dp0"
if "!REPO_ROOT:~-1!"=="\" set "REPO_ROOT=!REPO_ROOT:~0,-1!"
set "ELECTRON_RUN_AS_NODE="
set "ORCA_DEV_REPO_ROOT=!REPO_ROOT!"
set "ORCA_DEV_USER_DATA_PATH=%APPDATA%\orca-dev"

set "BUILD_STAMP=%~dp0out\.dashboard-host-head"
set "CUR_HEAD="
for /f "delims=" %%H in ('git -C "!REPO_ROOT!" rev-parse HEAD 2^>nul') do set "CUR_HEAD=%%H"
if not defined CUR_HEAD set "CUR_HEAD=unknown"
set "BUILT_HEAD="
if exist "%BUILD_STAMP%" set /p BUILT_HEAD=<"%BUILD_STAMP%"

set "HEAD_CHANGED=0"
if /i not "!CUR_HEAD!"=="!BUILT_HEAD!" set "HEAD_CHANGED=1"

set "NEED_ELECTRON_BUILD=!HEAD_CHANGED!"
if not exist "%~dp0out\main\index.js" set "NEED_ELECTRON_BUILD=1"
if not exist "%~dp0out\preload\index.js" set "NEED_ELECTRON_BUILD=1"
if not exist "%~dp0out\renderer\index.html" set "NEED_ELECTRON_BUILD=1"

set "NEED_WEB_BUILD=!HEAD_CHANGED!"
if not exist "%~dp0out\web\web-index.html" set "NEED_WEB_BUILD=1"

set "NEED_CLI_BUILD=!HEAD_CHANGED!"
if not exist "%~dp0out\cli\index.js" set "NEED_CLI_BUILD=1"

set "NEED_MOBILE_BUILD=!HEAD_CHANGED!"
if not exist "%~dp0out\mobile-web\manifest.json" set "NEED_MOBILE_BUILD=1"

set "NEED_ANY_BUILD=0"
if "!NEED_ELECTRON_BUILD!"=="1" set "NEED_ANY_BUILD=1"
if "!NEED_WEB_BUILD!"=="1" set "NEED_ANY_BUILD=1"
if "!NEED_CLI_BUILD!"=="1" set "NEED_ANY_BUILD=1"
if "!NEED_MOBILE_BUILD!"=="1" set "NEED_ANY_BUILD=1"

echo [%date% %time%] Starting Orca Host (preview mode, port 6769, head=!CUR_HEAD!) using "!NODE_BIN!" ... >> "!LOG_FILE!"

if "!NEED_ANY_BUILD!"=="1" (
    "!NODE_BIN!" "%~dp0config\scripts\workspace-package-build\build-workspace-packages.mjs" >> "!LOG_FILE!" 2>&1
    if errorlevel 1 goto :fail
)

if "!NEED_ELECTRON_BUILD!"=="1" (
    echo [%date% %time%] Building out\main, out\preload, out\renderer ... >> "!LOG_FILE!"
    "!NODE_BIN!" "%~dp0config\scripts\desktop-build\execution\run-electron-vite-build.mjs" >> "!LOG_FILE!" 2>&1
    if errorlevel 1 goto :fail
)

if "!NEED_WEB_BUILD!"=="1" (
    echo [%date% %time%] Building out\web bundle ... >> "!LOG_FILE!"
    "!NODE_BIN!" "%~dp0config\scripts\web-build\execution\run-vite-web-build.mjs" >> "!LOG_FILE!" 2>&1
    if errorlevel 1 goto :fail
)

if "!NEED_CLI_BUILD!"=="1" (
    echo [%date% %time%] Building out\cli bundle ... >> "!LOG_FILE!"
    if not defined ORCA_CLI_BUILD_COMPILER set "ORCA_CLI_BUILD_COMPILER=tsrs"
    "!NODE_BIN!" "%~dp0config\scripts\cli-build\build-cli.mjs" >> "!LOG_FILE!" 2>&1
    if errorlevel 1 goto :fail
    "!NODE_BIN!" "%~dp0config\scripts\cli-build\verify-cli-bin.mjs" --fix-executable --fix-package-json >> "!LOG_FILE!" 2>&1
    if errorlevel 1 goto :fail
)

REM Orca Mobile loads its workspace UI from this bundle; without it the phone says "Update Orca".
if "!NEED_MOBILE_BUILD!"=="1" (
    echo [%date% %time%] Building out\mobile-web bundle ... >> "!LOG_FILE!"
    "!NODE_BIN!" "%~dp0config\scripts\build\mobile-web-app\build-mobile-web-app-bundle.mjs" >> "!LOG_FILE!" 2>&1
    if errorlevel 1 echo [%date% %time%] WARNING: mobile-web bundle build failed; Web still starts, Orca Mobile will say "Update Orca". >> "!LOG_FILE!"
)

if "!NEED_ANY_BUILD!"=="1" (
    > "%BUILD_STAMP%" echo !CUR_HEAD!
)

"!NODE_BIN!" "%~dp0config\scripts\native-build\node-addons\ensure-native-runtime.mjs" --runtime=electron >> "!LOG_FILE!" 2>&1
if errorlevel 1 goto :fail

REM Keep the orca-dev CLI wrapper synced and on PATH (previously handled by run-electron-vite-dev.mjs).
"!NODE_BIN!" --input-type=module -e "import path from 'node:path'; import { prepareDevCliTerminalWrappers } from './config/scripts/development/launch/dev-cli-terminal-wrapper.mjs'; const repoRoot = process.env.ORCA_DEV_REPO_ROOT; prepareDevCliTerminalWrappers({ repoRoot, userDataPath: process.env.ORCA_DEV_USER_DATA_PATH, electronExecutable: path.join(repoRoot, 'node_modules', 'electron', 'dist', 'electron.exe') });" >> "!LOG_FILE!" 2>&1
if exist "%~dp0out\bin" set "PATH=%~dp0out\bin;!PATH!"
if exist "%APPDATA%\orca-dev\cli\bin" set "PATH=%APPDATA%\orca-dev\cli\bin;!PATH!"

REM Launch built static Electron bundle (no Vite dev HMR watcher) so upstream pulls cannot reload/crash the tray renderer and break Web/Mobile session-tabs.close with runtime_unavailable.
"!NODE_BIN!" "%~dp0config\scripts\development\launch\run-electron-vite-preview.mjs" --skipBuild -- --orca-start-in-tray >> "!LOG_FILE!" 2>&1
set "EXIT_CODE=%errorlevel%"
echo [%date% %time%] Orca Host exited with code !EXIT_CODE!. >> "!LOG_FILE!"
echo !EXIT_CODE! > "%EXIT_MARKER%" 2>nul
exit /b !EXIT_CODE!

:fail
set "EXIT_CODE=%errorlevel%"
echo [%date% %time%] Orca Host startup failed with code !EXIT_CODE!. >> "!LOG_FILE!"
echo !EXIT_CODE! > "%EXIT_MARKER%" 2>nul
exit /b !EXIT_CODE!
