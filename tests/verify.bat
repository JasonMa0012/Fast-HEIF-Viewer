@echo off
setlocal
cd /d "%~dp0..\apps\desktop"
call npm run verify
set "result=%errorlevel%"
if not defined FHV_TEST_NO_PAUSE pause
exit /b %result%
