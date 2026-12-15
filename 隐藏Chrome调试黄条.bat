@echo off
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\toggle_silent_debugger.ps1" -Interactive
pause
