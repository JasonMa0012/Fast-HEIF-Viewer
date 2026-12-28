@echo off
setlocal
cd /d "%~dp0apps\desktop"
call npm ci || exit /b 1
cargo fetch --locked --manifest-path src-tauri\Cargo.toml || exit /b 1
call npm run verify:unit
exit /b %errorlevel%
