@echo off
setlocal EnableExtensions

rem Debug CLI launcher: .\bin\yuque-cli.cmd check|books|docs|...
set "ROOT=%~dp0.."
for %%I in ("%ROOT%") do set "ROOT=%%~fI"

set "NODE_EXE="
if defined YUQUE_NODE if exist "%YUQUE_NODE%" set "NODE_EXE=%YUQUE_NODE%"
if not defined NODE_EXE if exist "%ROOT%\runtime\node\node.exe" set "NODE_EXE=%ROOT%\runtime\node\node.exe"
if not defined NODE_EXE if exist "%ROOT%\runtime\node.exe" set "NODE_EXE=%ROOT%\runtime\node.exe"

if not defined NODE_EXE for /d %%D in ("%APPDATA%\AionUi\aionui\runtime\node\node-*") do (
  if exist "%%~fD\node.exe" if not defined NODE_EXE set "NODE_EXE=%%~fD\node.exe"
)
if not defined NODE_EXE for /f "delims=" %%I in ('where node 2^>nul') do (
  if not defined NODE_EXE set "NODE_EXE=%%~fI"
)
if not defined NODE_EXE if exist "%ProgramFiles%\nodejs\node.exe" set "NODE_EXE=%ProgramFiles%\nodejs\node.exe"
if not defined NODE_EXE if exist "%LOCALAPPDATA%\Programs\nodejs\node.exe" set "NODE_EXE=%LOCALAPPDATA%\Programs\nodejs\node.exe"
if not defined NODE_EXE if exist "%USERPROFILE%\.volta\bin\node.exe" set "NODE_EXE=%USERPROFILE%\.volta\bin\node.exe"

if not defined NODE_EXE (
  echo [yuque-mcp] No Node.js runtime found. Run setup.ps1 once, or set YUQUE_NODE. 1>&2
  exit /b 1
)

"%NODE_EXE%" -e "const v=process.versions.node.split('.');process.exit((+v[0]>22||(+v[0]===22&&+v[1]>=5))?0:1)" >nul 2>nul
if errorlevel 1 (
  echo [yuque-mcp] Node.js at "%NODE_EXE%" is too old; need ^>= 22.5. 1>&2
  echo [yuque-mcp] Run setup.ps1 -Portable to provision runtime\node. 1>&2
  exit /b 1
)

"%NODE_EXE%" "%ROOT%\src\cli.js" %*
exit /b %ERRORLEVEL%
