// The way to the model for a session whose lease has no network: a CONNECT proxy on a socket, for the hosts of Claude alone.
// The connection stays encrypted between `claude` and Anthropic.
import { createServer } from 'node:http';
import { connect } from 'node:net';
import { chmodSync, rmSync } from 'node:fs';

export const HOSTS = ['api.anthropic.com:443', 'platform.claude.com:443'];

/**
 * @param {{path: string, hosts?: string[], dial?: (host: string, port: number) => import('node:net').Socket}} options
 * @returns {Promise<{close(): Promise<void>}>}
 */
export async function openTunnel({path, hosts = HOSTS, dial = (host, port) => connect({host, port})}) {
  rmSync(path, {force: true});
  const open = new Set(), keep = socket => { open.add(socket); socket.on('close', () => open.delete(socket)); socket.on('error', () => socket.destroy()); };
  const server = createServer((_, res) => res.writeHead(403).end());
  server.on('connection', keep);
  server.on('connect', (req, client, head) => {
    if (!hosts.includes(req.url)) { client.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n'); return; }
    const at = req.url.lastIndexOf(':'), far = dial(req.url.slice(0, at), Number(req.url.slice(at + 1)));
    keep(far);
    far.once('connect', () => { client.write('HTTP/1.1 200 Connection Established\r\n\r\n'); far.write(head); far.pipe(client); client.pipe(far); });
    far.on('close', () => client.destroy());
    client.on('close', () => far.destroy());
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(path, resolve); });
  chmodSync(path, 0o600);
  return {close: () => new Promise(resolve => { for (const s of open) s.destroy(); server.close(() => resolve()); })};
}
