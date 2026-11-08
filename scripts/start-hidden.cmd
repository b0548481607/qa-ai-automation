@echo off
rem Starts the run screen when Windows starts (put a shortcut to this file in the Startup folder).
rem It runs minimized and does not open the browser; open http://localhost:4000 when needed.
rem If the screen is already running, the second copy stops by itself (the port is taken).
cd /d "%~dp0.."
set QA_NO_OPEN=1
start "QA AI Platform" /min cmd /c "npm run ui >> history\server.log 2>&1"
