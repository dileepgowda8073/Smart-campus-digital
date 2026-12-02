@echo off
rem Double-click to start the Smart Campus Digital Twin. Extra arguments are passed on,
rem e.g.  run.cmd -Backfill   or   run.cmd dev   or   run.cmd stop

rem Files extracted from a downloaded zip are marked "from the internet", and PowerShell
rem refuses to run them ("not digitally signed"). Remove that mark from the project files.
powershell -NoProfile -ExecutionPolicy Bypass -Command "Get-ChildItem -LiteralPath '%~dp0' -Recurse -File | Unblock-File"

powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0run.ps1" %*
echo.
pause
