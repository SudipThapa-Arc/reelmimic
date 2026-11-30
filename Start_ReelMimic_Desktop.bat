@echo off
title ReelMimic Studio Server
cls
echo ============================================================
echo               ReelMimic Studio Launcher
echo ============================================================
echo.

set "REELMIMIC_DIR=C:\Users\SUDIP\Documents\reelmimic"
set "APP_DIR=%REELMIMIC_DIR%\app"

rem Ensure we navigate to the ReelMimic app directory
cd /d "%APP_DIR%"
if errorlevel 1 (
    echo [ERROR] Could not find ReelMimic directory at:
    echo         %APP_DIR%
    pause
    exit /b 1
)

rem Check if ReelMimic server is already active on port 4318
curl -sf -m 2 http://localhost:4318/api/health >nul 2>&1
if not errorlevel 1 (
    echo [INFO] ReelMimic server is already active on http://localhost:4318
    echo [INFO] Opening web app in your default browser...
    start "" http://localhost:4318
    goto :keep_open
)

echo [INFO] Starting ReelMimic Server from:
echo        %REELMIMIC_DIR%
echo [INFO] Resuming projects and saves from:
echo        %REELMIMIC_DIR%\projects
echo.

rem Build UI if dist is missing
if not exist "%APP_DIR%\dist" (
    echo [INFO] Building web frontend...
    call npm run build
)

rem Background probe: opens browser when the health endpoint answers
start "" /b cmd /d /q /c "(for /l %%i in (1,1,25) do (curl -sf -m 2 http://localhost:4318/api/health >nul 2>&1 && (start "" http://localhost:4318 & exit) || ping -n 2 127.0.0.1 >nul)) & echo [NOTICE] Server took longer to answer. Open http://localhost:4318 once ready."

echo [INFO] Starting server on http://localhost:4318 ...
echo [INFO] Keep this window open while using ReelMimic.
echo.
node server\index.ts

:keep_open
echo.
echo Press any key to close this window...
pause >nul
