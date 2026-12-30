@echo off
REM Dagster Designer - Backend Startup Script (Windows)

echo Starting Dagster Designer Backend...

cd /d "%~dp0backend"

where uv >nul 2>nul
if errorlevel 1 (
    echo Designer needs uv. Get it from https://docs.astral.sh/uv/ and run this again.
    exit /b 1
)

REM The versions in uv.lock, into .venv, with a Python that fits. --inexact keeps what you added yourself.
echo Installing dependencies...
uv sync --locked --inexact
if errorlevel 1 exit /b 1

REM Create necessary directories
if not exist "data" mkdir data
if not exist "projects" mkdir projects

REM Start the server
echo Starting FastAPI server on http://localhost:8000...
.venv\Scripts\python.exe -m uvicorn app.main:app --reload --host 0.0.0.0 --port 8000
