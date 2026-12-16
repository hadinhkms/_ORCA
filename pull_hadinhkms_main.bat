@echo off
setlocal

cd /d "%~dp0"

echo =======================================================
echo Bat dau pull hadinhkms/_ORCA main...
echo Thu muc repo: %cd%
echo =======================================================

set "GIT_DIR="
for /f "tokens=*" %%g in ('git rev-parse --git-dir 2^>nul') do set "GIT_DIR=%%g"
if "%GIT_DIR%"=="" goto :err_not_git

if exist "%GIT_DIR%\MERGE_HEAD" goto :err_in_progress
if exist "%GIT_DIR%\REBASE_HEAD" goto :err_in_progress
if exist "%GIT_DIR%\rebase-merge" goto :err_in_progress
if exist "%GIT_DIR%\rebase-apply" goto :err_in_progress
if exist "%GIT_DIR%\CHERRY_PICK_HEAD" goto :err_in_progress

git diff --name-only --diff-filter=U | findstr . >nul
if not errorlevel 1 goto :err_in_progress

git status --porcelain -- . ":(exclude)pull_hadinhkms_main.bat" | findstr . >nul
if not errorlevel 1 goto :err_dirty

set "CURRENT_BRANCH="
for /f "tokens=*" %%i in ('git branch --show-current') do set "CURRENT_BRANCH=%%i"
if not "%CURRENT_BRANCH%"=="main" goto :err_wrong_branch

echo Dang pull main tu hadinhkms/_ORCA...
git pull --ff-only https://github.com/hadinhkms/_ORCA.git main
if errorlevel 1 goto :err_pull

echo =======================================================
echo [THANH CONG] Da pull xong. Khong co lenh push nao duoc chay.
echo =======================================================
pause
exit /b 0

:err_not_git
echo [LOI] Thu muc hien tai khong phai git repository!
goto :error

:err_in_progress
echo [LOI] Repo dang co thao tac Git chua hoan tat hoac file conflict.
echo Vui long hoan tat hoac huy thao tac Git truoc khi chay lai.
goto :error

:err_dirty
echo [LOI] Working tree co thay doi local.
echo Hay commit hoac stash thay doi truoc khi pull de tranh mat du lieu.
goto :error

:err_wrong_branch
echo [LOI] Hien tai dang o nhanh "%CURRENT_BRANCH%", khong phai main.
echo Hay chuyen sang nhanh main truoc khi chay batch nay.
goto :error

:err_pull
echo [LOI] Pull that bai. Kiem tra ket noi, quyen truy cap va xem main co bi phan nhanh hay khong.
goto :error

:error
echo =======================================================
echo [THAT BAI] Khong co thay doi nao duoc push len GitHub.
echo =======================================================
pause
exit /b 1
