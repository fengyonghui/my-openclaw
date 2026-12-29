@echo off
setlocal EnableExtensions
REM ============================================
REM my-openclaw - Windows Startup Script (CMD)
REM Double-click to start the backend server
REM
REM Usage:
REM   start-windows.cmd            (default port 3001)
REM   start-windows.cmd 3002       (port 3002)
REM   set PORT=3002 && start-windows.cmd
REM ============================================

echo ============================================
echo  my-openclaw Windows Startup Script
echo ============================================
echo.

REM ---------------------------------------------------------------
REM Locate a real node.exe
REM NOTE: `where node` may resolve to a node.cmd shim (e.g. yarn/npm
REM       temp wrapper). Invoking a .cmd from a .cmd without `call`
REM       never returns control, so we explicitly prefer node.exe.
REM ---------------------------------------------------------------
set "NODE_EXE="
for /f "delims=" %%I in ('where node.exe 2^>nul') do (
    if not defined NODE_EXE set "NODE_EXE=%%I"
)
if not defined NODE_EXE goto :no_node

echo [OK] Node.js version:
"%NODE_EXE%" --version
echo.

REM Resolve project root.
REM   Layout A (repo):    <root>\scripts\start-windows.cmd  -> project root = <root>
REM   Layout B (release): <pkg>\start-windows.cmd            -> project root = <pkg>
REM In the release package backend/ is a sibling of this script, while in the
REM repo backend/ is a sibling of scripts/. Probe backend/ to tell them apart.
set "PROJECT_ROOT=%~dp0"
if not exist "%PROJECT_ROOT%backend\package.json" (
    for %%I in ("%~dp0..") do set "PROJECT_ROOT=%%~fI"
)

REM Install dependencies if node_modules is missing
if not exist "%PROJECT_ROOT%\backend\node_modules" (
    echo [INFO] Installing backend dependencies...
    cd /d "%PROJECT_ROOT%\backend"
    call npm install --registry https://registry.npmjs.org/
    cd /d "%PROJECT_ROOT%"
    echo.
)

REM ---------------------------------------------------------------
REM Resolve port
REM Priority: CLI argument > env PORT > env OPENCLAW_PORT > default 3001
REM ---------------------------------------------------------------
set "APP_PORT=%~1"
if "%APP_PORT%"=="" set "APP_PORT=%PORT%"
if "%APP_PORT%"=="" set "APP_PORT=%OPENCLAW_PORT%"
if "%APP_PORT%"=="" set "APP_PORT=3001"

REM Validate: numeric and within 1-65535, otherwise fall back to 3001
echo %APP_PORT%| findstr /R /C:"^[0-9][0-9]*$" >nul
if errorlevel 1 goto :invalid_port
if %APP_PORT% LSS 1 goto :invalid_port
if %APP_PORT% GTR 65535 goto :invalid_port
goto :port_ok

:no_node
echo [ERROR] Node.js not found. Please install Node.js 18+ first.
echo         https://nodejs.org
pause
exit /b 1

:invalid_port
echo [WARN] Invalid port "%APP_PORT%", falling back to 3001
set "APP_PORT=3001"

:port_ok
echo [INFO] Starting server on http://localhost:%APP_PORT%
echo        Press Ctrl+C to stop
echo.

cd /d "%PROJECT_ROOT%\backend"
set "PORT=%APP_PORT%"
set "OPENCLAW_PORT=%APP_PORT%"

REM `call` is required: npm is npm.cmd, and a .cmd invoked from a .cmd
REM without `call` would never hand control back.
call npm start -- --port %APP_PORT%
exit /b %ERRORLEVEL%
