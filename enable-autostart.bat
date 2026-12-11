@echo off
chcp 65001 >nul
title Cai dat Orca khoi dong cung Windows
cd /d "%~dp0"

echo ========================================================
echo     Cai dat Orca tu dong khoi dong cung Windows
echo ========================================================
echo.

set "STARTUP_DIR=%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup"
set "STARTUP_LNK=%STARTUP_DIR%\Orca Dashboard Web.lnk"
set "LEGACY_VBS=%STARTUP_DIR%\Orca Dashboard Web.vbs"
set "TARGET_VBS=%~dp0start-dashboard-web.vbs"
set "ICON_PATH=%~dp0resources\build\icon.ico"

if not exist "%STARTUP_DIR%" (
    echo [!] Khong tim thay thu muc Startup cua Windows: %STARTUP_DIR%
    pause
    exit /b 1
)

if exist "%LEGACY_VBS%" del /f /q "%LEGACY_VBS%" >nul 2>&1

powershell -NoProfile -Command "$sh = New-Object -ComObject WScript.Shell; $lnk = $sh.CreateShortcut('%STARTUP_LNK%'); $lnk.TargetPath = \"$env:SystemRoot\System32\wscript.exe\"; $lnk.Arguments = '\"%TARGET_VBS%\" --open'; $lnk.WorkingDirectory = '%~dp0'; $lnk.Description = 'Start Orca Host and open Web Dashboard'; if (Test-Path '%ICON_PATH%') { $lnk.IconLocation = '%ICON_PATH%,0' }; $lnk.Save()"

if exist "%STARTUP_LNK%" (
    echo [OK] DA CAI DAT THANH CONG!
    echo.
    echo Orca da duoc them vao thu muc Khoi dong cua Windows:
    echo   File: %STARTUP_LNK%
    echo.
    echo Tu bay gio:
    echo  - Moi khi bat may / khoi dong lai Windows, Orca se TU DONG CHAY NGAM.
    echo  - Cong 6769 luon san sang phuc vu Web Dashboard va Orca Mobile.
    echo  - Khong co cua so den ^(CMD^) nao hien len lam phien.
    echo  - Bieu tuong Orca se xuat hien tai Khay he thong ^(System Tray goc phai Taskbar^).
    echo.
) else (
    echo [LOI] Khong the tao shortcut tai: %STARTUP_LNK%
)

echo.
pause
