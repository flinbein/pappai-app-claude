// The programs that `claude` finds in its sandbox. They replace the shell and lead the traffic to the tunnel.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// Commands of the agent run beside `claude`, in another sandbox of the same lease. The sign-in is not there at all, so
// nothing has to hide it. The arguments are those of a shell: -c [-l] COMMAND.
const SHELL = `#!/bin/sh
exec /usr/local/bin/pappai run --rpc --env CLAUDECODE=1 --env GIT_EDITOR=true /bin/sh -c 'if command -v bash >/dev/null; then exec bash "$@"; else exec sh "$@"; fi' sh "$@"
`;
// Its descriptor 3 closes when it listens, and that is what the start of \`claude\` waits for.
const BRIDGE = `import { createServer, connect } from 'node:net';
import { closeSync } from 'node:fs';
const [port, path] = process.argv.slice(2);
createServer(a => {
  const b = connect(path);
  for (const [x, y] of [[a, b], [b, a]]) { x.on('error', () => {}); x.on('close', () => y.destroy()); x.pipe(y); }
}).listen(Number(port), '127.0.0.1', () => closeSync(3));
`;

// Stands for an MCP server in a window.
const PIPE = `import { connect } from 'node:net';
const socket = connect(process.argv[2]);
socket.on('error', () => process.exit(1));
socket.on('close', () => process.exit());
process.stdin.pipe(socket).pipe(process.stdout);
`;

/** Writes them into a folder, which launch() then lends. */
export function writeTools(dir) {
  mkdirSync(dir, {recursive: true, mode: 0o700});
  writeFileSync(join(dir, 'bash'), SHELL, {mode: 0o755});
  writeFileSync(join(dir, 'bridge.mjs'), BRIDGE);
  writeFileSync(join(dir, 'pipe.mjs'), PIPE);
  return dir;
}
