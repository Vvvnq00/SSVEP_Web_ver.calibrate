@echo off
title SSVEP Web Server
cd /d "%~dp0"

if not exist ".venv" (
    echo [1/3] Creating virtual environment .venv with Python 3.14...
    py -3.14 -m venv .venv
)

echo [2/3] Activating virtual environment and checking libraries...
call .venv\Scripts\activate.bat
python -m pip install --upgrade pip
pip install -r backend\requirements.txt

echo [3/3] Starting SSVEP Web Server...
cd backend
uvicorn main:app --reload --host 0.0.0.0 --port 8000
pause