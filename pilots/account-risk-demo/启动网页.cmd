@echo off
setlocal
chcp 65001 >nul
cd /d "%~dp0"
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0start.ps1" -OpenBrowser
set "app_exit_code=%errorlevel%"
if not "%app_exit_code%"=="0" (
  echo.
  echo Startup failed. Read the message above, then press any key to close.
  pause >nul
)
exit /b %app_exit_code%
