@echo off
rem ============================================================================================
rem  QA AI Platform - install and start on Windows, with one double-click.
rem  First time: installs Node.js (if missing), downloads the platform from GitHub, installs it,
rem  starts it and opens it in the browser. Next times: updates the code (your data stays) and starts.
rem  Your data (users, projects, history, sign-ins) lives in the install folder and is never overwritten.
rem ============================================================================================
chcp 65001 >nul
setlocal
if not defined QA_APP set "QA_APP=%USERPROFILE%\QA-AI-Platform"
set "APP=%QA_APP%"
set "ZIP=%TEMP%\qa-ai-platform.zip"
set "SRC=%TEMP%\qa-ai-platform-src"
if not defined PORT set "PORT=4002"

echo.
echo  QA AI Platform
echo  ----------------------------------------

rem --- 1. Node.js (22 or newer) ---
where node >nul 2>nul
if errorlevel 1 (
  echo  [1/4] Installing Node.js ...
  winget install -e --id OpenJS.NodeJS.LTS --silent --accept-package-agreements --accept-source-agreements
  set "PATH=%PATH%;%ProgramFiles%\nodejs"
) else (
  echo  [1/4] Node.js is installed
)
where node >nul 2>nul
if errorlevel 1 (
  echo  Node.js could not be installed automatically. Install it from https://nodejs.org and run this file again.
  pause
  exit /b 1
)

rem --- 2. The latest code from GitHub (your data folders are not in it, so they stay as they are) ---
echo  [2/4] Downloading the platform ...
if exist "%SRC%" rmdir /s /q "%SRC%"
powershell -NoProfile -ExecutionPolicy Bypass -Command "Invoke-WebRequest -UseBasicParsing 'https://github.com/b0548481607/qa-ai-automation/archive/refs/heads/main.zip' -OutFile '%ZIP%'; Expand-Archive -Force '%ZIP%' '%SRC%'"
if errorlevel 1 (
  echo  The download failed. Check the internet connection and run this file again.
  pause
  exit /b 1
)
robocopy "%SRC%\qa-ai-automation-main" "%APP%" /E /NFL /NDL /NJH /NJS /NP >nul

rem --- 3. Install ---
echo  [3/4] Installing (the first time takes a few minutes) ...
cd /d "%APP%"
call npm install --no-audit --no-fund --loglevel=error
call npm --prefix autoqa install --no-audit --no-fund --loglevel=error

rem --- 4. Start (the platform opens the browser by itself when it is up) ---
echo  [4/4] Starting. The platform opens in the browser: http://localhost:%PORT%
echo  Keep this window open while you work. Closing it stops the platform.
node --use-system-ca runner/server.js
pause
