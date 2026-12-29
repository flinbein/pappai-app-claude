# The controller's test image with the packages installed as a user would: from their archives.
FROM pappai-test-agents
RUN apk add --no-cache git openssl >/dev/null
WORKDIR /workspace/pkgs
# The program is large and changes rarely.
RUN npm init -y >/dev/null && npm i --no-audit --no-fund --silent @anthropic-ai/claude-agent-sdk@0.3.358 @xterm/headless@6.0.0
COPY kit.tgz tui.tgz claude.tgz ./
RUN npm pkg set 'overrides[@flinbein/pappai-agent-kit]=file:kit.tgz' 'overrides[@flinbein/pappai-tui]=file:tui.tgz' && npm i --ignore-scripts --no-audit --no-fund --silent ./kit.tgz ./tui.tgz ./claude.tgz
COPY provider.mjs fake-mcp.mjs ./tests/
RUN openssl req -x509 -newkey rsa:2048 -nodes -days 3650 -subj /CN=model.test -addext subjectAltName=DNS:model.test,IP:127.0.0.1 -keyout tests/key.pem -out tests/cert.pem 2>/dev/null
COPY linux/holder.mjs linux/terminal.py ./tests/
COPY linux/*.test.mjs linux/world.mjs linux/person.mjs /tmp/linux/
RUN for f in /tmp/linux/*.test.mjs; do cp $f /opt/pappai/tests/claude-$(basename $f .test.mjs).test.ts; done && cp /tmp/linux/world.mjs /opt/pappai/tests/claude-world.ts && cp /tmp/linux/person.mjs /opt/pappai/tests/claude-person.ts
WORKDIR /opt/pappai
