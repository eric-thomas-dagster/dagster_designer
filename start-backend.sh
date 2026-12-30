#!/bin/bash

# Dagster Designer - Backend Startup Script

echo "Starting Dagster Designer Backend..."

cd "$(dirname "$0")/backend" || exit 1

if ! command -v uv >/dev/null 2>&1; then
    echo "Designer needs uv. Get it from https://docs.astral.sh/uv/ (on a Mac: brew install uv), then run this again."
    exit 1
fi

# The versions in uv.lock, into .venv, with a Python that fits. --inexact keeps what you added yourself, like the test tools.
uv sync --locked --inexact || exit 1

# Create necessary directories
mkdir -p data projects

# Start the server
echo "Starting FastAPI server on http://localhost:8000..."
# Disable auto-reload to prevent interrupting async background tasks (dependency installation)
# For development: manually restart the server when you change backend code
exec .venv/bin/python -m uvicorn app.main:app --host 0.0.0.0 --port "${PORT:-8000}"
