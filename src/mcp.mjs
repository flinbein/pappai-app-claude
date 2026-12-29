// The MCP servers of a session, for Claude Code. They stay in this process, and the messages go through the pipe of the
// program: so a lease without a network needs nothing more, and nobody else can reach them. A window has no such pipe; there
// a small program (tools.mjs) stands for each server and passes the messages to a socket in a folder that only it sees.
import { chmodSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { readLines } from '@flinbein/pappai-agent-kit/lines';

const NEWS = {jsonrpc: '2.0', method: 'notifications/tools/list_changed'};

/** What the SDK takes for a server of its own: it gives its transport to connect(). upstream: from openServers. */
class Server {
  #upstream; #transport = null; #asked = new Map(); #empty = false; #always;
  /** always: the model has these tools at once and does not search for them. */
  constructor(upstream, always) {
    this.#upstream = upstream; this.#always = always;
    upstream.onTools = () => this.#news();
  }
  #news() { this.#empty = false; void this.#transport?.send(NEWS); }

  async connect(transport) {
    this.#transport = transport;
    transport.onmessage = m => void this.#serve(m);
    await transport.start();
  }
  async close() { this.#transport = null; }

  async #serve({id, method, params}) {
    if (method === 'notifications/cancelled') this.#asked.get(params?.requestId)?.abort();
    if (id === undefined || method === undefined) return;
    const gone = new AbortController();
    this.#asked.set(id, gone);
    const answer = await this.#answer(method, params, gone.signal);
    this.#asked.delete(id);
    if (!gone.signal.aborted) await this.#transport?.send({jsonrpc: '2.0', id, ...answer});
  }
  /** The program does not come back to a server that failed, so one that is away is an empty one until it answers. */
  async #answer(method, params, signal) {
    const {hello} = this.#upstream;
    if (method === 'initialize') return {result: {...(hello ?? {serverInfo: {name: 'away', version: '0'}}), protocolVersion: params?.protocolVersion ?? hello?.protocolVersion, capabilities: {...hello?.capabilities, tools: {listChanged: true}}}};
    if (method === 'tools/list' && !hello) { this.#empty = true; return {result: {tools: []}}; }
    const answer = await this.#upstream.request(method, params, signal);
    if (method === 'tools/list' && this.#always) for (const tool of answer.result?.tools ?? []) tool._meta = {...tool._meta, 'anthropic/alwaysLoad': true};
    return answer;
  }
  /** Tries again to reach a server that was away. */
  async retry() {
    if (!this.#empty) return;
    await this.#upstream.probe(10_000);
    if (this.#upstream.hello && this.#empty) this.#news();
  }
}

/** For the options of query(). The tools of pappai are few, and the instructions name them. */
export function sdkServers(servers) {
  const all = servers.map(({name, upstream}) => ({type: 'sdk', name, instance: new Server(upstream, name === 'pappai')}));
  return {mcpServers: Object.fromEntries(all.map(s => [s.name, s])), retry: () => Promise.all(all.map(s => s.instance.retry()))};
}

/** For a window: a socket for each server in the folder, by its place in the list. */
export async function socketServers(servers, dir) {
  const open = new Set(), all = await Promise.all(servers.map(async ({name, upstream}, i) => {
    const path = join(dir, `mcp-${i}.sock`);
    const server = createServer(socket => {
      open.add(socket);
      const transport = {start: async () => {}, send: async m => { if (!socket.destroyed) socket.write(JSON.stringify(m) + '\n'); }}, own = new Server(upstream, name === 'pappai');
      socket.on('error', () => {});
      socket.on('close', () => { open.delete(socket); void own.close(); });
      void own.connect(transport);
      readLines(socket, line => { let m; try { m = JSON.parse(line); } catch { return; } transport.onmessage(m); });
    });
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(path, resolve); });
    chmodSync(path, 0o600);
    return {name, server, socket: `mcp-${i}.sock`};
  }));
  return {servers: all.map(({name, socket}) => ({name, socket})), close: () => { for (const s of open) s.destroy(); for (const {server} of all) server.close(); }};
}
