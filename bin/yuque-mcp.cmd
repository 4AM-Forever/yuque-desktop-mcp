@echo off
setlocal EnableExtensions

rem Resolve the repository root from this script's location.
set "ROOT=%~dp0.."
for %%I in ("%ROOT%") do set "ROOT=%%~fI"

set "NODE_EXE="

rem 1) Explicit override: YUQUE_NODE=C:\path\to\node.exe
if defined YUQUE_NODE if exist "%YUQUE_NODE%" set "NODE_EXE=%YUQUE_NODE%"

rem 2) Portable runtime provisioned by setup.ps1
if not defined NODE_EXE if exist "%ROOT%\runtime\node\node.exe" set "NODE_EXE=%ROOT%\runtime\node\node.exe"
if not defined NODE_EXE if exist "%ROOT%\runtime\node.exe" set "NODE_EXE=%ROOT%\runtime\node.exe"

rem 3) Node bundled with AionUi (matches the >=22.5 requirement)
if not defined NODE_EXE for /d %%D in ("%APPDATA%\AionUi\aionui\runtime\node\node-*") do (
  if exist "%%~fD\node.exe" if not defined NODE_EXE set "NODE_EXE=%%~fD\node.exe"
)

rem 4) node on PATH
if not defined NODE_EXE for /f "delims=" %%I in ('where node 2^>nul') do (
  if not defined NODE_EXE set "NODE_EXE=%%~fI"
)

rem 5) Common install locations
if not defined NODE_EXE if exist "%ProgramFiles%\nodejs\node.exe" set "NODE_EXE=%ProgramFiles%\nodejs\node.exe"
if not defined NODE_EXE if exist "%LOCALAPPDATA%\Programs\nodejs\node.exe" set "NODE_EXE=%LOCALAPPDATA%\Programs\nodejs\node.exe"
if not defined NODE_EXE if exist "%USERPROFILE%\.volta\bin\node.exe" set "NODE_EXE=%USERPROFILE%\.volta\bin\node.exe"

if not defined NODE_EXE (
  echo [yuque-mcp] No Node.js runtime found. 1>&2
  echo [yuque-mcp] Run setup.ps1 once to provision a portable runtime, or set YUQUE_NODE. 1>&2
  exit /b 1
)

"%NODE_EXE%" -e "const v=process.versions.node.split('.');process.exit((+v[0]>22||(+v[0]===22&&+v[1]>=5))?0:1)" >nul 2>nul
if errorlevel 1 (
  echo [yuque-mcp] Node.js at "%NODE_EXE%" is too old; need ^>= 22.5. 1>&2
  echo [yuque-mcp] Run setup.ps1 -Portable to provision runtime\node. 1>&2
  exit /b 1
)

"%NODE_EXE%" "%ROOT%\src\index.js" %*
exit /b %ERRORLEVEL%
