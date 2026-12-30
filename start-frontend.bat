@echo off
REM Dagster Designer - Frontend Startup Script (Windows)

echo Starting Dagster Designer Frontend...

cd /d "%~dp0frontend"

REM Check if node_modules exists. npm is a script itself: without "call", this one would end when npm does.
if not exist "node_modules" (
    echo Installing dependencies...
    call npm install
    if errorlevel 1 exit /b 1
)

REM Start the dev server
echo Starting Vite dev server on http://localhost:5173...
call npm run dev
