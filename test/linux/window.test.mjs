// An agent whose window a person opened in the panel exchanges files with that person.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import WebSocket from 'ws';
import { createAccount } from '../src/accounts.ts';
import { createSession } from '../src/auth.ts';
import { createHttpServer } from '../src/http.ts';
import { attachWebSockets } from '../src/web-socket.ts';
import { test, until, world } from './claude-world.ts';
import { listen } from './ws-helpers.ts';

/** A signed-in person who runs a method on a terminal of the panel, and the part of the browser in the transfers. */
async function person(t, w) {
  const account = createAccount(w.ctx, 'ana@example.test', false, null).id;
  const id = w.ctx.tree.create('~', 'user', {name: 'Ana', account, permissions: [{node: '~/**', methods: true, lease: true}]}).id;
  const cookie = `pappai_session=${createSession(w.ctx, account)}`, server = createHttpServer(w.ctx);
  attachWebSockets(server, w.ctx);
  const port = await listen(server);
  t.after(() => { server.closeAllConnections(); server.close(); });
  const socket = async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/ws/web?as=${id}`, {headers: {origin: 'http://localhost:3000', cookie}});
    ws.on('error', () => {});
    t.after(() => ws.terminate());
    await new Promise(r => ws.once('open', r));
    return ws;
  };
  const ws = await socket(), frames = [];
  let taken = 0, reply, home;
  ws.on('message', d => { const m = JSON.parse(String(d)); if (m.method === 'terminal.transfer') frames.push(m.params); else if (m.id === 1) reply = m; });
  const answer = frame => ws.send(JSON.stringify({id: 2, method: 'terminal.transfer.answer', params: {request: 1, ...frame}}));
  return {
    tmp: w.ctx.tmp.dir(id),
    async open(node, input) {
      ({home} = input);
      const streamKey = randomBytes(16).toString('hex');
      ws.send(JSON.stringify({id: 1, method: 'call', params: {node, method: 'probe.window', input, streamKey, streams: ['terminal'], terminal: {rows: 24, cols: 80}, transfers: true, lease: {exec: true, files: true, rpc: true}}}));
      (await socket()).send(JSON.stringify({stream: {key: streamKey, channel: 'terminal'}}));
    },
    result: () => until('the end of the window', () => reply, 40_000).then(m => { assert.ok(!m.error, JSON.stringify(m)); return JSON.parse(readFileSync(join(home, 'result.json'), 'utf8')); }),
    async asked() { const f = await until(`request ${taken}: ${JSON.stringify(reply)}`, () => reply ? assert.fail(JSON.stringify(reply)) : frames.filter(f => f.transfer)[taken], 25_000); taken++; return f.transfer; },
    download: async id => (await fetch(`http://127.0.0.1:${port}/api/transfers/${id}`, {headers: {cookie}})).text(),
    async give(id, name, text) {
      answer({transferFiles: {id, files: [{name, size: Buffer.byteLength(text)}]}});
      const f = await until('the turn of the file', () => frames.find(f => f.transferSend?.id === id)), s = await socket();
      s.send(JSON.stringify({stream: {key: f.transferSend.key, channel: 'browser'}}));
      s.send(Buffer.from(text), {binary: true});
      s.close();
    },
  };
}

test('the agent of a window sends and requests files, with its tools', async t => {
  const w = await world(t), holder = await w.holder(), ana = await person(t, w);
  writeFileSync(join(ana.tmp, 'r.txt'), 'report');
  await ana.open(holder.id, holder.input(['tool mcp__pappai__pappai_send_file {"path":"/tmp/r.txt"}', 'tool mcp__pappai__pappai_request_file {"folder":"/tmp/in","prompt":"Photos"}']));
  const sent = await ana.asked();
  assert.deepEqual([sent.kind, sent.name], ['download', 'r.txt']);
  assert.equal(await ana.download(sent.id), 'report');
  const wanted = await ana.asked();
  assert.deepEqual([wanted.kind, wanted.prompt], ['upload', 'Photos']);
  await ana.give(wanted.id, 'a b.txt', 'one');
  const {results, errors} = await ana.result();
  assert.match(results[1].text, /\/tmp\/in\/a b\.txt/, errors);
  assert.equal(readFileSync(join(ana.tmp, 'in/a b.txt'), 'utf8'), 'one');
});

test('the agent of a window sends and requests files, with commands', async t => {
  const w = await world(t), holder = await w.holder(), ana = await person(t, w);
  writeFileSync(join(ana.tmp, 'r.txt'), 'report');
  await ana.open(holder.id, holder.input(['sh pappai download r.txt && echo SENT', 'sh pappai upload in.txt && cat in.txt']));
  const sent = await ana.asked();
  assert.equal(await ana.download(sent.id), 'report');
  await ana.give((await ana.asked()).id, 'x.txt', 'from Ana');
  const {results, errors} = await ana.result();
  assert.match(results[0].text, /SENT/, errors);
  assert.match(results[1].text, /from Ana/, errors);
});
