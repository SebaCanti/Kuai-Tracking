@echo off
setlocal
cd /d "%~dp0"

where node >nul 2>&1
if errorlevel 1 (
  echo.
  echo Node.js is required for Start Kuai Tracking.
  echo Install from https://nodejs.org/ and run this file again.
  echo.
  pause
  exit /b 1
)

REM Free port 3100 if an old / hung server is still bound
for /f "tokens=5" %%P in ('netstat -ano ^| findstr /R /C:":3100 .*LISTENING"') do (
  echo Stopping old process on port 3100 ^(PID %%P^)...
  taskkill /F /PID %%P >nul 2>&1
)

echo Starting Kuai Tracking on http://localhost:3100/ ...
start "Kuai Tracking Server" /MIN cmd /c "node server\index.js"
timeout /t 2 /nobreak >nul
start "" "http://localhost:3100/?v=276"
exit /b 0
