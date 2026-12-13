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

REM Avoid spawning a duplicate build/host if run-electron-vite-dev.mjs is already starting up.
powershell -NoProfile -ExecutionPolicy Bypass -Command "$repo = [regex]::Escape('%~dp0'.TrimEnd('\')); $p = Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object { $_.Name -eq 'node.exe' -and $_.CommandLine -match 'run-electron-vite-dev\.mjs' -and $_.CommandLine -match $repo }; if ($p) { exit 0 } else { exit 1 }"
if not errorlevel 1 (
    exit /b 0
)

REM If the primary log is still locked by a dying process, fall back so startup never fails silently.
(type nul > "%LOG_FILE%") 2>nul
if errorlevel 1 (
    set "LOG_FILE=%~dp0start-dashboard-web-fallback.log"
    (type nul > "!LOG_FILE!") 2>nul
)

echo [%date% %time%] Starting Orca Host (single port 6769 for Web + Mobile) using "!NODE_BIN!" ... >> "!LOG_FILE!"
if not exist "%~dp0out\web\web-index.html" (
    echo [%date% %time%] Building out\web bundle ... >> "!LOG_FILE!"
    "!NODE_BIN!" "%~dp0node_modules\vite\bin\vite.js" build --config vite.web.config.ts >> "!LOG_FILE!" 2>&1
    if errorlevel 1 goto :fail
)

"!NODE_BIN!" "%~dp0config\scripts\workspace-package-build\build-workspace-packages.mjs" >> "!LOG_FILE!" 2>&1
if errorlevel 1 goto :fail
if not exist "%~dp0out\cli\index.js" (
    echo [%date% %time%] Building out\cli bundle ... >> "!LOG_FILE!"
    if not defined ORCA_CLI_BUILD_COMPILER set "ORCA_CLI_BUILD_COMPILER=tsrs"
    "!NODE_BIN!" "%~dp0config\scripts\cli-build\build-cli.mjs" >> "!LOG_FILE!" 2>&1
    if errorlevel 1 goto :fail
    "!NODE_BIN!" "%~dp0config\scripts\cli-build\verify-cli-bin.mjs" --fix-executable --fix-package-json >> "!LOG_FILE!" 2>&1
    if errorlevel 1 goto :fail
)
REM Orca Mobile loads its workspace UI from this bundle; without it the phone says "Update Orca".
if not exist "%~dp0out\mobile-web\manifest.json" (
    echo [%date% %time%] Building out\mobile-web bundle ... >> "!LOG_FILE!"
    "!NODE_BIN!" "%~dp0config\scripts\build\mobile-web-app\build-mobile-web-app-bundle.mjs" >> "!LOG_FILE!" 2>&1
    if errorlevel 1 echo [%date% %time%] WARNING: mobile-web bundle build failed; Web still starts, Orca Mobile will say "Update Orca". >> "!LOG_FILE!"
)
"!NODE_BIN!" "%~dp0config\scripts\native-build\node-addons\ensure-native-runtime.mjs" --runtime=electron >> "!LOG_FILE!" 2>&1
if errorlevel 1 goto :fail
"!NODE_BIN!" "%~dp0config\scripts\development\launch\run-electron-vite-dev.mjs" -- --orca-start-in-tray >> "!LOG_FILE!" 2>&1
set "EXIT_CODE=%errorlevel%"
echo [%date% %time%] Orca Host exited with code !EXIT_CODE!. >> "!LOG_FILE!"
echo !EXIT_CODE! > "%EXIT_MARKER%" 2>nul
exit /b !EXIT_CODE!

:fail
set "EXIT_CODE=%errorlevel%"
echo [%date% %time%] Orca Host startup failed with code !EXIT_CODE!. >> "!LOG_FILE!"
echo !EXIT_CODE! > "%EXIT_MARKER%" 2>nul
exit /b !EXIT_CODE!
