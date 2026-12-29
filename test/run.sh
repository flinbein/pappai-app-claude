#!/bin/sh
# Runs the tests on Linux with the real Claude Code and a stand-in for the model: sh test/run.sh [TEST_FILE...]. Needs
# Docker, and pappai-agent-kit next to this folder or in KIT_SOURCE.
set -eu
here=$(cd "$(dirname "$0")/.." && pwd)
kit=$(cd "${KIT_SOURCE:-$here/../pappai-agent-kit}" && pwd)
command -v cygpath >/dev/null && { here=$(cygpath -m "$here"); kit=$(cygpath -m "$kit"); export MSYS_NO_PATHCONV=1; }
image=pappai-claude-unit:0.3.358
docker image inspect $image >/dev/null 2>&1 || docker build -q -t $image - >/dev/null <<EOF
FROM node:26-alpine
WORKDIR /app
RUN npm init -y >/dev/null && npm i --no-audit --no-fund --silent @anthropic-ai/claude-agent-sdk@0.3.358 && mkdir -p node_modules/@flinbein
EOF
[ $# -gt 0 ] || set -- 'test/*.test.mjs'
# No network: the sign-in is not real, and nobody outside should see it.
i=0 failed=0 pids= shards=${SHARDS:-3} out=$(mktemp -d)
while [ $i -lt "$shards" ]; do
  i=$((i + 1))
  docker run --rm --network none -e "SHARD=$i/$shards" --tmpfs /tmp:exec -v "$here/package.json:/app/package.json:ro" -v "$here/src:/app/src:ro" -v "$here/test:/app/test:ro" -v "$kit:/app/node_modules/@flinbein/pappai-agent-kit:ro" \
  $image node --test --test-timeout=30000 "$@" > "$out/$i" 2>&1 &
  pids="$pids $!"
done
for p in $pids; do wait "$p" || failed=1; done
cat "$out"/*
exit $failed
