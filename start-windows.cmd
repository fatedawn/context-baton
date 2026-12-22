@echo off
setlocal
if "%CONTEXT_BATON_AUTO_ARCHIVE%"=="" set "CONTEXT_BATON_AUTO_ARCHIVE=1"

where node >nul 2>nul
if errorlevel 1 (
  echo [context-baton] Node.js ^>= 20 is required. Install from https://nodejs.org/ and re-run.
  exit /b 1
)

if "%CONTEXT_BATON_AUTO_ARCHIVE%"=="0" (
  echo [context-baton] Safe auto-archive/export is OFF ^(CONTEXT_BATON_AUTO_ARCHIVE=0^).
) else (
  echo [context-baton] Safe auto-archive/export is ON by default ^(PID-verified, redacted-only^). Turn off with --no-auto-archive or CONTEXT_BATON_AUTO_ARCHIVE=0.
)

if "%~1"=="" (
  node "%~dp0bin\context-baton.mjs" demo
) else (
  node "%~dp0bin\context-baton.mjs" %*
)
exit /b %ERRORLEVEL%
