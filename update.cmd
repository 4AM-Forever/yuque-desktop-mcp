@echo off
setlocal
rem Double-click to check GitHub for a newer release.
rem Only application files are replaced; runtime\, node_modules\ and
rem mcp-config.json are preserved.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0update.ps1" %*
echo.
pause
