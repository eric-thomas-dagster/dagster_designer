#!/bin/bash

# Dagster Designer - Frontend Startup Script

echo "Starting Dagster Designer Frontend..."

cd "$(dirname "$0")/frontend" || exit 1

# Check if node_modules exists
if [ ! -d "node_modules" ]; then
    echo "Installing dependencies..."
    npm install || exit 1
fi

# Start the dev server
echo "Starting Vite dev server on http://localhost:5173..."
npm run dev
