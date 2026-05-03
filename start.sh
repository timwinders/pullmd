#!/bin/bash
# PullMD MCP Server — startup script

SERVER="/Users/timwinders/ai/automation/pullmd/server.js"

case "$1" in
  start)
    echo "Starting PullMD MCP server..."
    node "$SERVER" &
    PID=$!
    echo "$PID" > /tmp/pullmd.pid
    echo "PullMD started (PID: $PID)"
    ;;
  stop)
    PID=$(cat /tmp/pullmd.pid 2>/dev/null)
    if [ -n "$PID" ]; then
      kill "$PID" 2>/dev/null
      echo "PullMD stopped (PID: $PID)"
    else
      echo "PullMD is not running"
    fi
    ;;
  restart)
    $0 stop
    sleep 1
    $0 start
    ;;
  status)
    PID=$(cat /tmp/pullmd.pid 2>/dev/null)
    if [ -n "$PID" ] && kill -0 "$PID" 2>/dev/null; then
      echo "PullMD is running (PID: $PID)"
    else
      echo "PullMD is not running"
      rm -f /tmp/pullmd.pid
    fi
    ;;
  *)
    echo "Usage: $0 {start|stop|restart|status}"
    exit 1
    ;;
esac
