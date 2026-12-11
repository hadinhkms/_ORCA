@echo off
chcp 65001 >nul
title Tat Orca khoi dong cung Windows
cd /d "%~dp0"

echo ========================================================
echo     Tat Orca tu dong khoi dong cung Windows
echo ========================================================
echo.

set "STARTUP_DIR=%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup"
set "STARTUP_LNK=%STARTUP_DIR%\Orca Dashboard Web.lnk"
set "LEGACY_VBS=%STARTUP_DIR%\Orca Dashboard Web.vbs"

if exist "%STARTUP_LNK%" (
    del /f /q "%STARTUP_LNK%"
    echo [OK] Da xoa: %STARTUP_LNK%
) else (
    echo [i] Khong thay shortcut: %STARTUP_LNK%
)

if exist "%LEGACY_VBS%" (
    del /f /q "%LEGACY_VBS%"
    echo [OK] Da xoa file cu: %LEGACY_VBS%
)

echo.
echo Hoan tat! Orca se khong tu dong khoi dong cung Windows nua.
echo.
pause
