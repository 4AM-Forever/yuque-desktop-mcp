@echo off
setlocal
rem One-click entry: works around PowerShell ExecutionPolicy and never needs Node.js preinstalled.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0setup.ps1" %*
exit /b %ERRORLEVEL%
