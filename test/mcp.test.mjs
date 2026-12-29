import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { spawnMcp } from '@flinbein/pappai-agent-kit/bridge';
import { setup, test, until } from './helpers.mjs';

const FAKE = fileURLToPath(new URL('fake-mcp.mjs', import.meta.url));
/** failures: the refusal of a server by its node. */
const fakes = (failures = {}, spawned = []) => ({spawned, connect: (server, session) => { spawned.push([server.node ?? 'pappai', session]); return spawnMcp(process.execPath, [FAKE, server.node ? `GitHub ${server.node}` : 'pappai', ...(failures[server.node] ? [failures[server.node]] : [])]); }});
const given = (nodes, pappai = false) => ({mcpLease: 'M', mcp: nodes.map(node => ({node})), pappai});
/** Tools that the model has, and those that it is told to search for. */
const tools = w => w.provider.requests.at(-1).tools.map(x => x.name).filter(n => n.startsWith('mcp__')).sort();
const named = w => new Set(JSON.stringify(w.provider.requests.at(-1).messages).match(/(?<=\\n)mcp__\w+/g));
const all = name => ['crash', 'grow', 'slow', 'whoami'].map(n => `mcp__${name}__${n}`);

test('Claude sees the tools of pappai and of the connections and calls them', async t => {
  const f = fakes(), w = await setup(t, f), access = given(['A'], true);
  const made = await w.sessions.create({lessor: 'ann', lease: 'L1', settings: {cwd: w.project, model: 'claude-haiku-5-5'}, access}), row = w.index.get(made.session);
  assert.deepEqual(made, {session: row.session, mcp: [{node: 'A', ok: true}]});
  assert.match((await w.run(row, 'tool mcp__github_a__whoami {}', {access})).output, /GitHub A 1/);
  assert.deepEqual([tools(w), [...named(w)].sort()], [all('pappai'), all('github_a')]);
  assert.match((await w.run(row, 'tool mcp__pappai__whoami {}', {access})).output, /pappai 1/);
  assert.ok(f.spawned.some(([node, session]) => node === 'pappai' && session === row.session));
  assert.match(JSON.stringify(w.provider.requests[0].system), /MCP connections of this APP/);
});

test('a session without them has no such tools', async t => {
  const w = await setup(t, fakes()), row = await w.create();
  await w.run(row, 'hello');
  assert.deepEqual([tools(w), named(w).size], [[], 0]);
});

test('a connection that is away is named, does not stop the session and comes back with a message', async t => {
  const failures = {B: 'pappai.permission_denied'}, w = await setup(t, fakes(failures)), access = given(['B']);
  const input = {lessor: 'ann', lease: 'L1', settings: {cwd: w.project, model: 'claude-haiku-5-5'}, access};
  await assert.rejects(w.sessions.create({...input, strict: true}), e => { assert.deepEqual([e.code, e.data.mcp[0].node], ['mcp_unavailable', 'B']); return true; });
  const {session, mcp} = await w.sessions.create(input), row = w.index.get(session);
  assert.deepEqual(mcp, [{node: 'B', ok: false, error: {code: 'pappai.permission_denied', hint: 'Give this APP the permission {"node":"B","methods":"mcp.use"}'}}]);
  assert.equal((await w.run(row, 'hello', {access})).output, 're:hello');
  assert.equal(named(w).size, 0);
  delete failures.B;
  await until('the tools', async () => { await w.run(row, 'again', {access}); return named(w).size === 4; });
  assert.equal(w.started.length, 1);
});

test('new tools of a server appear in the same process, and a server that ends comes back', async t => {
  const w = await setup(t, fakes()), access = given(['A']), row = await w.create({access});
  await w.run(row, 'tool mcp__github_a__grow {}', {access});
  await until('the tool', async () => { await w.run(row, 'again', {access}); return named(w).has('mcp__github_a__grown'); });
  assert.match((await w.run(row, 'tool mcp__github_a__crash {}', {access})).output, /connection was lost/);
  assert.match((await w.run(row, 'tool mcp__github_a__whoami {}', {access})).output, /GitHub A 1/);
  assert.equal(w.started.length, 1);
});

test('an interrupted turn cancels its call', async t => {
  const w = await setup(t, fakes()), access = given(['A']), row = await w.create({access});
  const {turn} = await w.send(row, 'tool mcp__github_a__slow {}', {access});
  await until('the call', () => w.sessions.running(row.session).length);
  await w.sessions.interrupt(row);
  assert.equal((await w.sessions.wait(row.session, turn)).status, 'interrupted');
  // The program tells the model about the cancelled call with the next message.
  await w.run(row, 'hello', {access});
  assert.match((await w.run(row, 'tool mcp__github_a__whoami {}', {access})).output, /GitHub A/);
});
