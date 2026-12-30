#!/bin/bash

# Dagster Designer - Backend Startup Script

echo "Starting Dagster Designer Backend..."

cd "$(dirname "$0")/backend" || exit 1

# Install into .venv. uv brings its own Python; without uv, a Mac's own python3 is too old, so look for a newer one.
if command -v uv >/dev/null 2>&1; then
    [ -d ".venv" ] || uv venv --python 3.12 .venv || exit 1
    uv pip install --python .venv/bin/python -r pyproject.toml || exit 1
else
    if [ ! -d ".venv" ]; then
        for name in python3.12 python3.11; do
            command -v "$name" >/dev/null 2>&1 && PYTHON="$name" && break
        done
        if [ -z "$PYTHON" ]; then
            echo "Designer needs uv, or Python 3.11 or 3.12. Get uv from https://docs.astral.sh/uv/ (on a Mac: brew install uv), then run this again."
            exit 1
        fi
        "$PYTHON" -m venv .venv || exit 1
    fi
    .venv/bin/python -m pip install -r requirements.txt || exit 1
fi

# Create necessary directories
mkdir -p data projects

# Start the server
echo "Starting FastAPI server on http://localhost:8000..."
# Disable auto-reload to prevent interrupting async background tasks (dependency installation)
# For development: manually restart the server when you change backend code
exec .venv/bin/python -m uvicorn app.main:app --host 0.0.0.0 --port "${PORT:-8000}"
