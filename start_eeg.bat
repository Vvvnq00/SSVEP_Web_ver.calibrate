@echo off
title SSVEP EEG Server
chcp 65001 >nul
set PYTHONIOENCODING=utf-8
cd /d "%~dp0"
set "PY=%~dp0.venv\Scripts\python.exe"

if not exist "%PY%" goto novenv
"%PY%" -c "import pylsl, gpype" || goto nolib
where tailscale >nul 2>nul || goto nots

rem Public link (.ts.net). Close the "Tailscale Funnel" window to stop public access.
start "Tailscale Funnel" cmd /k tailscale funnel 8000

rem main.py starts FastAPI and also launches s3e1_bci_core.py (LSL) by itself.
cd backend
"%PY%" main.py
goto end

:novenv
echo .venv not found. Run setup_and_run.bat first.
goto end
:nolib
echo pylsl or gpype is missing in .venv.
goto end
:nots
echo Tailscale is not installed.
:end
pause
