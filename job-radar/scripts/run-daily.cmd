@echo off
setlocal
cd /d "%~dp0..\.."
node "job-radar\scripts\fetch.mjs" --publish >> "%LOCALAPPDATA%\job-radar-run.log" 2>&1
endlocal
