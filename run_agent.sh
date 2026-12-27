#!/bin/bash
export NVM_DIR="$HOME/.nvm"
[ -s "$NVM_DIR/nvm.sh" ] && \. "$NVM_DIR/nvm.sh"

if [ -f /home/xin/my-agent/.env ]; then
  export TAVILY_API_KEY=$(grep '^TAVILY_API_KEY=' /home/xin/my-agent/.env | cut -d '=' -f2-)
fi

# 信任平台临时代理 CA
export NODE_TLS_REJECT_UNAUTHORIZED=0

/home/xin/.nvm/versions/node/v20.20.2/bin/node --no-warnings \
  /home/xin/my-agent/node_modules/.bin/tsx \
  /home/xin/my-agent/src/headless.ts "$@"
code=$?

# 归档每次运行的 trace 与参数，便于复盘（不改变 stdout / exit code）
if [ -f "$PWD/trace.jsonl" ]; then
  d="/home/xin/my-agent/runlogs/$(date +%H%M%S)-$$"
  mkdir -p "$d"
  cp "$PWD/trace.jsonl" "$d/trace.jsonl" 2>/dev/null
  printf '%s\n' "$@" > "$d/args.txt" 2>/dev/null
fi
exit $code
