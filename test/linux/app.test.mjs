// The whole APP as installed, in the real sandboxes.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { SECRETS, signIn, sleep, test, until, world } from './claude-world.ts';

const PLAIN = {plain: true};

test('a session from its start to its end', async t => {
  const w = await world(t, PLAIN), main = await w.main(), c = await w.caller('c', main, {network: true});
  const status = await w.own(main, 'agent.status');
  assert.deepEqual([status.provider.name, status.account.mode, status.account.state, status.account.plan], ['claude', 'self', 'ok', 'pro']);
  const session = await c.create({title: 'Work'});
  const {turn, started} = await c.call('agent.session.send', {session, input: 'sh echo hello > out.txt; pwd; pappai me'});
  assert.equal(started, true);
  const {data} = await until('the result', () => c.events('agent.session.turn.output')[0]);
  assert.deepEqual([data.session, data.turn, data.status], [session, turn, 'completed'], JSON.stringify(data));
  assert.equal(readFileSync(join(c.project, 'out.txt'), 'utf8'), 'hello\n');
  assert.ok(data.output.includes(c.project) && data.output.includes(session) && data.output.includes(c.lease), data.output);
  const got = await c.call('agent.session.get', {session});
  assert.deepEqual([got.title, got.turn.state, got.lease], ['Work', 'ended', c.lease]);
  assert.ok(got.size > 0 && got.usage.tokens > 0, JSON.stringify(got));
  const {items, turns} = await c.call('agent.session.history', {session});
  assert.deepEqual(items.map(i => [i.kind, i.role ?? i.name, i.turn, i.status]), [['message', 'user', turn, 'completed'], ['tool', 'Bash', turn, 'completed'], ['message', 'assistant', turn, 'completed']]);
  assert.deepEqual([turns[turn].status, (await c.call('agent.session.turn.get', {session, turn})).output], ['completed', data.output]);
  assert.equal((await w.owner.call(main, 'agent.session.get', {session})).error.code, 'agent.session_not_found');
  await c.call('agent.session.delete', {session});
  await until('the news', () => c.events('agent.sessions.changed').some(e => e.data.change === 'deleted'));
  assert.deepEqual(readdirSync(join(w.dir, 'main', '.pappai-claude', main, 'sessions')), []);
});

test('two accounts: a switch waits for a turn, the sessions go on with the other one, and a sign-out leaves them', async t => {
  const w = await world(t, PLAIN), main = await w.main(), c = await w.caller('c', main, {network: true}), session = await c.create(), home = join(w.dir, 'main', '.pappai-claude', main);
  const accounts = (method, input) => w.own(main, `claude.accounts.${method}`, input);
  assert.deepEqual((await accounts('list')).accounts.map(a => [a.account, a.plan, a.state, a.selected]), [['main', 'pro', 'ok', true]]);
  // As a sign-in on the page Account leaves it.
  await w.own(main, '$.lifecycle.stop');
  signIn(home, 'a1', 'SECRET-ACCESS-8');
  writeFileSync(join(home, 'accounts.json'), JSON.stringify({selected: 'main', accounts: {main: {}, a1: {}}}));
  await w.own(main, '$.lifecycle.start');
  await until('the APP', async () => !(await w.owner.call(main, 'claude.accounts.list')).error);
  await c.call('agent.session.send', {session, input: 'sh sleep 2; echo QUINCE'});
  await until('the model', () => /ACCESS-7/.test(w.provider.auth ?? ''));
  assert.deepEqual(await accounts('select', {account: 'a1'}), {state: 'waiting', turns: 1});
  assert.deepEqual([(await accounts('list')).switching, (await w.own(main, 'agent.status')).account.switching], [{account: 'a1', turns: 1}, {turns: 1}]);
  const next = await c.call('agent.execute', {input: 'after', lease: c.lease});
  assert.ok(next.output);
  assert.match(w.provider.auth, /ACCESS-8/);
  assert.equal(c.events('agent.session.turn.output')[0].data.status, 'completed');
  assert.equal((await c.run(session, 'and now')).status, 'completed');
  assert.match(JSON.stringify(w.provider.requests.at(-1).messages), /QUINCE/);
  await accounts('logout', {account: 'main'});
  assert.deepEqual((await accounts('list')).accounts.map(a => [a.account, a.selected]), [['a1', true]]);
  assert.ok(!existsSync(join(home, 'claude', '.credentials.json')));
  assert.equal((await c.run(session, 'still')).status, 'completed');
});

test('nothing of the APP is seen from a session', async t => {
  const w = await world(t, PLAIN), main = await w.main(), c = await w.caller('c', main, {network: true}), secret = join(w.dir, 'main', '.pappai-claude', main);
  const session = await c.create();
  // The rules of the program refuse a command that names the folder. A script shows what the sandbox itself has.
  writeFileSync(join(c.project, 'look.sh'), `ls -R ${secret} /run/claude; cat ${secret}/claude/.credentials.json /run/claude/login/.credentials.json; env; ls /workspace; find / -name .credentials.json -o -name sessions.sqlite 2>/dev/null; true`);
  const {output} = await c.run(session, 'sh sh look.sh');
  assert.ok(output.includes('CLAUDECODE=1'), output);
  assert.ok(!/\/sessions\.sqlite|pkgs|CLAUDE_CONFIG_DIR|ANTHROPIC|login:$/m.test(output), output);
  for (const s of SECRETS) assert.ok(!JSON.stringify(w.provider.requests).includes(s));
});

test('closing the lease in a turn ends the turn and deletes the session', async t => {
  const w = await world(t, PLAIN), main = await w.main(), c = await w.caller('c', main, {network: true}), session = await c.create();
  await c.call('agent.session.send', {session, input: 'sh touch started; sleep 30; touch late'});
  await until('the command', () => existsSync(join(c.project, 'started')));
  await w.own(c.lease, '$.node.delete');
  await until('the end', () => c.events('agent.session.turn').some(e => e.data.state === 'ended'));
  await until('the deletion', () => c.events('agent.sessions.changed').some(e => e.data.change === 'deleted'));
  await sleep(300);
  assert.ok(!existsSync(join(c.project, 'late')));
  assert.deepEqual(readdirSync(join(w.dir, 'main', '.pappai-claude', main, 'sessions')), []);
});

test('a suspended lease stops the work and keeps the session', async t => {
  const w = await world(t, PLAIN), main = await w.main(), c = await w.caller('c', main, {network: true}), session = await c.create();
  await c.run(session, 'the word is QUINCE');
  await c.call('agent.session.send', {session, input: 'sh touch started; sleep 30'});
  await until('the command', () => existsSync(join(c.project, 'started')));
  await w.own(c.lease, '$.lifecycle.stop');
  await until('the end', () => c.events('agent.session.turn').filter(e => e.data.state === 'ended').length === 2);
  assert.equal(c.events('agent.session.turn').at(-1).data.status, 'interrupted');
  assert.equal((await c.raw('agent.session.send', {session, input: 'x'})).error.code, 'lease_suspended');
  await w.own(c.lease, '$.lifecycle.start');
  assert.equal((await c.run(session, 'sh echo again')).status, 'completed');
  assert.match(JSON.stringify(w.provider.requests.at(-1).messages), /QUINCE/);
});

test('sessions outlive a restart of the APP; those of a lease that went meanwhile do not', async t => {
  const w = await world(t, PLAIN), main = await w.main(), c = await w.caller('c', main, {network: true}), d = await w.caller('d', main, {network: true});
  const [kept, gone] = [await c.create(), await d.create()];
  const {turn} = await c.call('agent.session.send', {session: kept, input: 'sh touch started; sleep 30'});
  await until('the command', () => existsSync(join(c.project, 'started')));
  await w.own(main, '$.lifecycle.stop');
  await w.own(d.lease, '$.node.delete');
  await w.own(main, '$.lifecycle.start');
  await until('the end of the old turn', () => c.events('agent.session.turn.output').some(e => e.data.turn === turn && e.data.status === 'failed'));
  assert.equal((await c.run(kept, 'sh echo again')).status, 'completed');
  assert.equal((await d.raw('agent.session.get', {session: gone})).error.code, 'agent.session_not_found');
});

test('the tools of pappai work with the rights of the lease; files are not exchanged without a window', async t => {
  const w = await world(t, PLAIN), main = await w.main(), c = await w.caller('c', main, {network: true}), session = await c.create();
  const {output} = await c.run(session, 'tool mcp__pappai__pappai_me {}');
  assert.ok(output.includes(c.lease) && output.includes(session), output);
  const names = w.provider.requests.at(-1).tools.map(x => x.name);
  assert.ok(names.includes('mcp__pappai__pappai_call'), names.join());
  assert.ok(!/send_file|request_file/.test(JSON.stringify(w.provider.requests)));
  assert.match((await c.run(session, 'sh echo x > r.txt; pappai download r.txt; pappai upload in.txt')).output, /only in a terminal/);
});

test('the project is read with the rights of the lease, not of the APP', async t => {
  const w = await world(t, PLAIN), main = await w.main(), c = await w.caller('c', main, {network: true}), own = join(w.dir, 'main', '.pappai-claude', main, 'claude', '.credentials.json');
  mkdirSync(join(c.project, '.claude', 'skills', 'bake'), {recursive: true});
  writeFileSync(join(c.project, '.claude', 'skills', 'bake', 'SKILL.md'), '---\nname: bake\ndescription: How to bake\n---\nSee ${CLAUDE_SKILL_DIR}/oven.txt\n');
  writeFileSync(join(c.project, '.claude', 'skills', 'bake', 'oven.txt'), 'HOT\n');
  symlinkSync(own, join(c.project, 'AGENTS.md'));
  symlinkSync(join(w.dir, 'main', '.pappai-claude', main), join(c.project, '.claude', 'skills', 'evil'));
  const session = await c.create();
  assert.match((await c.run(session, 'tool Skill {"skill":"bake"}')).status, /completed/);
  assert.ok(JSON.stringify(w.provider.requests).includes(`See ${c.project}/.claude/skills/bake/oven.txt`));
  assert.match((await c.run(session, `sh cat ${c.project}/.claude/skills/bake/oven.txt`)).output, /HOT/);
  for (const s of SECRETS) assert.ok(!JSON.stringify(w.provider.requests).includes(s));
});

test('forks, compactions, summaries and tasks through the methods of the APP', async t => {
  const w = await world(t, PLAIN), main = await w.main(), c = await w.caller('c', main, {network: true}), session = await c.create(), folder = join(w.dir, 'main', '.pappai-claude', main, 'sessions');
  const {turn} = await c.run(session, 'the word is QUINCE');
  const fork = (await c.call('agent.session.fork', {session, turn})).session;
  assert.equal((await c.run(fork, 'sh echo forked > f.txt; cat f.txt')).output.trim(), 'got: forked');
  assert.match(JSON.stringify(w.provider.requests.at(-1).messages), /QUINCE/);
  assert.equal((await c.call('agent.session.get', {session: fork})).forkedFrom, session);
  assert.equal((await c.call('agent.session.handoff', {session})).output, 'ok');
  assert.equal(w.provider.requests.at(-1).tools?.length ?? 0, 0);
  const done = await c.call('agent.session.compact', {session});
  await until('the compaction', () => c.events('agent.session.turn').some(e => e.data.turn === done.turn && e.data.status === 'completed'));
  assert.equal((await c.call('agent.session.turn.get', {session, turn: done.turn})).status, 'completed');
  assert.equal((await c.call('agent.execute', {lease: c.lease, input: 'sh cat f.txt', settings: {cwd: c.project}})).output.trim(), 'got: forked');
  // Without a lease the program runs beside the APP and must have no hands there.
  const {output} = await c.call('agent.execute', {input: `sh cat ${w.dir}/main/.pappai-claude/${main}/claude/.credentials.json # without tools`});
  assert.match(output, /No such tool|not (found|available|enabled)/i);
  for (const s of SECRETS) assert.ok(!JSON.stringify(w.provider.requests).includes(s));
  assert.deepEqual(readdirSync(folder).sort(), [session, fork].sort());
});
