import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { request } from 'node:http';
import { createServer, connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openTunnel } from '../src/tunnel.mjs';

const path = () => process.platform === 'win32' ? `\\\\.\\pipe\\tunnel-${process.pid}-${Math.random()}` : join(mkdtempSync(join(tmpdir(), 'tunnel-')), 's');
const ask = (socketPath, target) => new Promise((resolve, reject) => {
  const req = request({socketPath, method: 'CONNECT', path: target});
  req.on('connect', (res, socket) => resolve({status: res.statusCode, socket})).on('response', res => resolve({status: res.statusCode})).on('error', reject).end();
});

test('the tunnel leads to the hosts of the model and nowhere else', {skip: process.platform === 'win32' && 'a pipe has no mode'}, async t => {
  const far = createServer(s => s.on('error', () => {}).pipe(s)); await new Promise(r => far.listen(0, '127.0.0.1', r)); t.after(() => far.close());
  const p = path(), dialled = [], tunnel = await openTunnel({path: p, hosts: ['model.test:443'], dial: (host, port) => { dialled.push([host, port]); return connect(far.address().port, '127.0.0.1'); }});
  t.after(() => tunnel.close());
  for (const other of ['example.com:443', 'model.test:80', '127.0.0.1:443', 'model.test.:443']) assert.equal((await ask(p, other)).status, 403, other);
  assert.deepEqual(dialled, []);
  const {status, socket} = await ask(p, 'model.test:443');
  assert.equal(status, 200);
  socket.write('hello');
  assert.equal(String(await new Promise(r => socket.once('data', r))), 'hello');
  assert.deepEqual(dialled, [['model.test', 443]]);
  const closed = new Promise(r => socket.once('close', r)); await tunnel.close(); await closed;
});
