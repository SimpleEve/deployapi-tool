@echo off
REM ============================================================
REM  DeployAPI Tool - one-click START (dev mode: tauri dev)
REM  Usage: double-click in Explorer, or run  scripts\start.cmd
REM ============================================================
setlocal
cd /d "%~dp0.."
echo [start] DeployAPI Tool  -  tauri dev (hot reload)
echo [start] project: %CD%
echo [start] Close this window or press Ctrl+C to stop.
echo [start] Or run scripts\stop.cmd to force-stop from anywhere.
echo.
call npm run tauri:dev
echo.
echo [start] tauri dev exited.
pause
endlocal
