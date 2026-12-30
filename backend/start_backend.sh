#!/bin/bash

# Kill any existing processes on port 8000
echo "Checking for existing processes on port 8000..."
PIDS=$(lsof -ti:8000 2>/dev/null)
if [ -n "$PIDS" ]; then
    echo "Killing existing processes: $PIDS"
    kill -9 $PIDS
    sleep 1
fi

# Install what uv.lock says and start, the same way as from the project folder
exec env PORT=8000 "$(dirname "$0")/../start-backend.sh"
