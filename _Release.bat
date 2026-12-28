@echo off
setlocal
cd /d "%~dp0apps\desktop"
if not exist node_modules call npm ci
if not exist node_modules exit /b 1
call npm run tauri:build
exit /b %errorlevel%
