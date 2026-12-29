// APPs of the package that use the account of another one.
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { PKGS, SECRETS, sleep, test, until, world } from './claude-world.ts';

const PLAIN = {plain: true}, NET = {network: true};
const started = c => until('the command', () => existsSync(join(c.project, 'started')));

test('a session through a profile from its start to its end', async t => {
  const w = await world(t, PLAIN), main = await w.main(), p = await w.profile('p', main);
  assert.deepEqual(p.warnings, []);
  const status = await w.own(p.id, 'agent.status');
  assert.deepEqual([status.provider.name, status.account.mode, status.account.state, status.account.plan], ['claude', 'lease', 'ok', 'pro']);
  assert.ok((await w.own(p.id, 'agent.models')).models.length > 0);
  const c = await w.caller('c', p.id, NET), session = await c.create({title: 'Work'});
  const {turn} = await c.call('agent.session.send', {session, input: 'sh echo hello > out.txt; pwd; pappai me'});
  const {data} = await until('the result', () => c.events('agent.session.turn.output')[0]);
  assert.deepEqual([data.session, data.turn, data.status], [session, turn, 'completed'], JSON.stringify(data));
  assert.equal(readFileSync(join(c.project, 'out.txt'), 'utf8'), 'hello\n');
  assert.ok(data.output.includes(session) && data.output.includes(c.lease), data.output);
  assert.equal((await c.call('agent.session.history', {session})).items.length, 3);
  assert.equal((await c.call('agent.session.list')).sessions[0].title, 'Work');
  // The profile itself keeps nothing, and the session is for whoever gave its lease: not for the main APP either.
  assert.ok(!existsSync(join(w.dir, 'p', '.pappai-claude', p.id, 'sessions')));
  assert.equal((await w.owner.call(main, 'agent.session.get', {session})).error.code, 'agent.session_not_found');
  await c.call('agent.session.delete', {session});
  await until('the news', () => c.events('agent.sessions.changed').some(e => e.data.change === 'deleted'));
  assert.deepEqual(readdirSync(join(w.dir, 'main', '.pappai-claude', main, 'sessions')), []);
});

test('a profile neither reads the sessions of another one nor hears of them', async t => {
  const w = await world(t, PLAIN), main = await w.main(), [a, b] = [await w.profile('a', main), await w.profile('b', main)], ca = await w.caller('ca', a.id, NET), cb = await w.caller('cb', b.id, NET);
  const session = await ca.create();
  await ca.run(session, 'hello');
  await until('events of a', () => ca.events('agent.session.turn.output').length);
  for (const [method, input] of [['get'], ['history'], ['send', {input: 'x'}], ['delete'], ['interrupt'], ['fork'], ['compact'], ['handoff']]) assert.equal((await cb.raw(`agent.session.${method}`, {session, ...input})).error?.code, 'agent.session_not_found', method);
  assert.deepEqual(await cb.call('agent.session.list'), {sessions: []});
  await sleep(300);
  assert.deepEqual(cb.events().filter(e => e.name !== 'agent.status.changed'), []);
  assert.equal((await cb.raw('agent.session.create', {lease: ca.lease})).error.code, 'permission_denied');
});

test('forks, compactions, summaries and tasks through a profile', async t => {
  const w = await world(t, PLAIN), main = await w.main(), p = await w.profile('p', main), c = await w.caller('c', p.id, NET), session = await c.create();
  await c.run(session, 'the word is QUINCE');
  const fork = (await c.call('agent.session.fork', {session})).session;
  assert.equal((await c.run(fork, 'sh echo forked | tee f.txt')).output.trim(), 'got: forked');
  assert.match(JSON.stringify(w.provider.requests.at(-1).messages), /QUINCE/);
  assert.equal((await c.call('agent.session.handoff', {session})).output, 'ok');
  const {turn} = await c.call('agent.session.compact', {session});
  await until('the compaction', () => c.events('agent.session.turn').some(e => e.data.turn === turn && e.data.status === 'completed'));
  assert.equal((await c.call('agent.execute', {lease: c.lease, input: 'sh cat f.txt', settings: {cwd: c.project}})).output.trim(), 'got: forked');
  assert.match((await c.call('agent.execute', {input: 'sh id # without tools'})).output, /No such tool|not (found|available|enabled)/i);
  const task = c.raw('agent.execute', {lease: c.lease, input: 'sh touch started; sleep 30', settings: {cwd: c.project}});
  await started(c);
  await w.own(c.lease, '$.node.delete');
  assert.equal((await task).error?.code, 'lease_revoked');
});

test('sessions of a profile outlive a restart of the main APP; those of a lease that went meanwhile do not', async t => {
  const w = await world(t, PLAIN), main = await w.main(), p = await w.profile('p', main), c = await w.caller('c', p.id, NET), d = await w.caller('d', p.id, NET);
  const [kept, gone] = [await c.create(), await d.create()];
  await c.run(kept, 'the word is QUINCE');
  const {turn} = await c.call('agent.session.send', {session: kept, input: 'sh touch started; sleep 30'});
  await started(c);
  await w.own(main, '$.lifecycle.stop');
  assert.equal((await w.own(p.id, 'agent.status')).account.state, 'main_unreachable');
  assert.equal((await c.raw('agent.session.list')).error.code, 'account_unavailable');
  await w.own(d.lease, '$.node.delete');
  await w.own(main, '$.lifecycle.start');
  await until('the account', async () => (await w.own(p.id, 'agent.status')).account.state === 'ok');
  const cut = await c.call('agent.session.turn.get', {session: kept, turn});
  assert.deepEqual([cut.state, cut.status], ['ended', 'failed']);
  assert.equal((await c.run(kept, 'sh echo again')).status, 'completed');
  assert.match(JSON.stringify(w.provider.requests.at(-1).messages), /QUINCE/);
  await until('the sweep', async () => !(await w.own(main, 'agent.session.list')).sessions.some(s => s.session === gone));
  await until('events again', () => c.events('agent.session.turn.output').some(e => e.data.output?.includes('again')));
});

test('the MCP connections of a profile work without a permission of the caller', async t => {
  const w = await world(t, PLAIN), main = await w.main();
  const mcp = await w.app({handlers: {use: {run: {command: process.execPath, args: [`${PKGS}/tests/fake-mcp.mjs`, 'Tracker']}, timeoutMs: null}},
    features: {'mcp.use': {type: 'method', handler: 'use', description: 'x', streams: {stdin: 'required', stdout: 'required'}, timeoutMs: null, schema: {input: {type: 'object', properties: {tools: {type: 'object'}}}}}}},
    {name: 'tracker', permissions: [], files: {open: [], keys: {code: {origin: '~', key: 'workspace', path: '/pkgs', access: 'R'}}}});
  const p = await w.profile('p', main, {permissions: [{node: mcp, methods: 'mcp.use'}], mcp: [{node: mcp, tools: {readOnly: true}}]});
  assert.deepEqual(p.warnings, []);
  const c = await w.caller('c', p.id, NET), made = await c.call('agent.session.create', {lease: c.lease, settings: {cwd: c.project}, strict: true});
  assert.match((await c.run(made.session, 'tool mcp__tracker__whoami {}')).output, /Tracker 1/, JSON.stringify(made));
  const q = await w.profile('q', main, {mcp: [{node: mcp}]}), d = await w.caller('d', q.id, NET);
  assert.deepEqual(q.warnings.map(x => [x.field, x.code]), [['/mcp/0', 'permission_denied']]);
  assert.equal((await d.raw('agent.session.create', {lease: d.lease, strict: true})).error.code, 'mcp_unavailable');
});

test('a switch of the account of the main APP ends the turns of a profile', async t => {
  const w = await world(t, PLAIN), main = await w.main(), p = await w.profile('p', main), c = await w.caller('c', p.id, NET);
  const session = await c.create(), run = c.raw('agent.session.run', {session, input: 'sh touch started; sleep 30; touch late'});
  await started(c);
  await w.own(main, 'agent.config.set', {config: {account: {lease: p.lease}}});
  assert.equal((await run).result?.status, 'failed', JSON.stringify(await run));
  await until('the end', () => c.events('agent.session.turn').some(e => e.data.state === 'ended'));
});

test('an agent of the main APP cannot name the lease of somebody else', async t => {
  const w = await world(t, PLAIN), main = await w.main(), victim = await w.caller('victim', main, NET);
  const c = await w.caller('c', main, {...NET, rights: [{node: main, methods: ['account.**', 'agent.**']}]}), session = await c.create();
  const {output} = await c.run(session, `sh pappai call ${main} account.session.create '{"userLease": "${victim.lease}"}' 2>&1; true`);
  assert.match(output, /permission_denied/);
  for (const s of SECRETS) assert.ok(!JSON.stringify(w.provider.requests).includes(s));
});
