import assert from 'node:assert/strict';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { Gate, WAIT } from '@flinbein/pappai-agent-kit/accounts';
import { MethodError } from '@flinbein/pappai-agent-kit/runtime';
import { access, setup, sleep, test, until } from './helpers.mjs';

const code = expected => e => { assert.equal(e.code, expected, e.stack); return true; };

test('a session starts no process until its first message', async t => {
  const w = await setup(t), row = await w.create({title: 'First'});
  assert.equal(w.started.length, 0);
  assert.deepEqual(w.events, [{name: 'sessions.changed', session: row.session, change: 'created'}]);
  assert.deepEqual([row.title, row.lessor, row.lease, row.turn], ['First', 'ann', 'L1', null]);
});

test('turns of one session: IDs, answers, events', async t => {
  const w = await setup(t), row = await w.create();
  const {turn, started} = await w.send(row, 'hello');
  assert.equal(started, true);
  assert.equal(w.index.get(row.session).turn, turn);
  assert.deepEqual(await w.sessions.wait(row.session, turn), {turn, status: 'completed', output: 're:hello'});
  const second = await w.run(row, 'again');
  assert.equal(second.output, 're:again');
  assert.notEqual(second.turn, turn);
  assert.equal(w.started.length, 1, 'one process serves both');
  assert.deepEqual(w.turns(row).map(({turn, state, status}) => ({turn, state, ...(status ? {status} : {})})),
    [{turn, state: 'working'}, {turn, state: 'ended', status: 'completed'}, {turn: second.turn, state: 'working'}, {turn: second.turn, state: 'ended', status: 'completed'}]);
  assert.deepEqual(w.events.findLast(e => e.name === 'session.turn.output'), {name: 'session.turn.output', session: row.session, ...second});
  assert.ok(w.events.some(e => e.name === 'session.changed'));
  const now = w.index.get(row.session);
  assert.deepEqual([now.turn, now.preview, now.state.lastTurn], [null, 'hello', second.turn]);
  assert.ok(now.state.usage.tokens > 0 && now.state.usage.window > 0, JSON.stringify(now.state.usage));
});

test('a message to a running turn joins it', async t => {
  const w = await setup(t), row = await w.create();
  const {turn} = await w.send(row, 'sh sleep 1; echo made');
  await until('the command', () => w.sessions.running(row.session).length);
  await assert.rejects(w.send(row, 'x', {turn: 'new'}), code('agent.busy'));
  await assert.rejects(w.send(row, 'x', {turn: 'other'}), code('agent.turn_ended'));
  assert.deepEqual(await w.send(row, 'and this'), {turn, started: false});
  const {output} = await w.sessions.wait(row.session, turn);
  assert.equal(output, 'ran:made');
  assert.equal(w.provider.requests.length, 2);
  assert.match(JSON.stringify(w.provider.requests[1].messages), /and this/);
  await sleep(300);
  assert.equal(w.turns(row).length, 2);
});

test('a message that comes too late for a turn begins the next one', async t => {
  const w = await setup(t), row = await w.create();
  const {turn} = await w.send(row, 'wait one');
  await until('the model', () => w.provider.waiting());
  assert.deepEqual(await w.send(row, 'two'), {turn, started: false});
  w.provider.go();
  assert.equal((await w.sessions.wait(row.session, turn)).output, 're:wait one');
  await until('the second turn', () => w.turns(row).length === 4);
  const next = w.turns(row)[2];
  assert.equal(next.state, 'working');
  assert.notEqual(next.turn, turn);
  assert.equal((await w.sessions.wait(row.session, next.turn)).output, 're:two');
});

test('messages sent together become one turn after another', async t => {
  const w = await setup(t), row = await w.create();
  const sent = await Promise.all([w.send(row, 'a'), w.send(row, 'b')]);
  assert.deepEqual(sent.map(s => s.started), [true, false]);
  await until('both', () => { const texts = JSON.stringify(w.provider.requests.at(-1)?.messages ?? []); return texts.includes('"a"') && texts.includes('"b"') && !w.index.get(row.session).turn; });
});

test('an interrupted turn ends at once, and what waited in it is not sent', async t => {
  const w = await setup(t), row = await w.create();
  const {turn} = await w.send(row, 'sh sleep 20');
  await until('the command', () => w.sessions.running(row.session).length);
  await w.send(row, 'later');
  const from = Date.now(), end = w.sessions.wait(row.session, turn);
  await w.sessions.interrupt(row);
  assert.deepEqual(await end, {turn, status: 'interrupted'});
  assert.ok(Date.now() - from < 3000);
  await sleep(700);
  assert.equal(w.turns(row).length, 2);
  assert.equal(w.index.get(row.session).turn, null);
  assert.equal((await w.run(row, 'next')).output, 're:next');
  await w.sessions.interrupt(row);
});

/** Sessions with two accounts behind a gate. */
async function switching(t) {
  let account = 'main', w;
  const gate = new Gate({turns: () => w.sessions.turns});
  w = await setup(t, {gate, account: () => account});
  return {...w, gate, use: async id => { await gate.idle(); account = id; gate.open(); }};
}

test('a switch of the account lets a turn end, and what comes meanwhile runs on the new one', async t => {
  const w = await switching(t), a = await w.create(), b = await w.create();
  const {turn} = await w.send(a, 'wait one'), end = w.sessions.wait(a.session, turn);
  await until('the model', () => w.provider.waiting());
  w.gate.close();
  const used = w.use('a1'), later = [w.run(b, 'two'), w.sessions.execute({input: 'three', lease: 'L1', settings: {}, access})];
  assert.deepEqual(await w.send(a, 'joins'), {turn, started: false});
  await sleep(100);
  assert.deepEqual([w.gate.count, w.started.map(s => s.account)], [1, ['main']]);
  w.provider.go();
  assert.equal((await end).status, 'completed');
  await used;
  assert.deepEqual((await Promise.all(later)).map(r => r.output), ['re:two', 're:three']);
  await until('the first session rests', () => !w.index.get(a.session).turn);
  // Its idle process has the former account and is replaced.
  assert.equal((await w.run(a, 'four')).output, 're:four');
  assert.ok(w.started.slice(1).every(s => s.account === 'a1') && w.started.at(-1).session === a.session, JSON.stringify(w.started.map(s => s.account)));
  assert.match(JSON.stringify(w.provider.requests.at(-1).messages), /wait one/);
});

test('what waits for a switch goes with its caller, its session and an interruption', async t => {
  const w = await switching(t), [a, b, c] = [await w.create(), await w.create(), await w.create()], abort = new AbortController();
  w.gate.close();
  const failed = [w.send(a, 'x', {signal: abort.signal}), w.send(b, 'x'), w.sessions.compact(c, {access})].map(p => p.then(() => 'sent', e => e.code));
  await sleep(20);
  abort.abort(); await w.sessions.interrupt(b); await w.sessions.delete(c);
  assert.deepEqual(await Promise.all(failed), Array(3).fill('agent.turn_failed'));
  w.gate.open();
  await sleep(100);
  assert.equal(w.started.length, 0);
});

test('a switch that does not wait interrupts turns and tasks', async t => {
  const w = await switching(t), a = await w.create();
  const {turn} = await w.send(a, 'wait'), end = w.sessions.wait(a.session, turn), task = w.sessions.execute({input: 'sh sleep 20', lease: 'L1', settings: {}, access}).then(() => null, e => e.code);
  await until('both', () => w.provider.waiting() && w.provider.requests.length >= 2);
  w.gate.close();
  assert.equal(await w.gate.enter(() => {}), WAIT);
  await w.sessions.interruptAll();
  assert.deepEqual([(await end).status, await task], ['interrupted', 'agent.turn_failed']);
  await w.gate.idle();
  w.gate.open();
});

test('an error of the model fails the turn, and the session goes on', async t => {
  const w = await setup(t), row = await w.create();
  const {status, error, output} = await w.run(row, 'fail');
  assert.deepEqual([status, output], ['failed', undefined]);
  assert.match(error, /refused/);
  assert.equal((await w.run(row, 'well')).status, 'completed');
});

test('a sign-in that is refused is reported', async t => {
  let expired = 0;
  const w = await setup(t, {signedIn: false, onExpired: () => expired++}), row = await w.create();
  const r = await w.run(row, 'hello');
  assert.equal(r.status, 'failed');
  assert.equal(expired, 1);
});

test('run gives up waiting, and the turn goes on', async t => {
  const w = await setup(t), row = await w.create();
  const {turn, status} = await w.run(row, 'wait', {timeoutMs: 100});
  assert.equal(status, 'working');
  await until('the model', () => w.provider.waiting());
  const stop = new AbortController(), second = w.sessions.run(row, {input: 'x', access, signal: stop.signal});
  setTimeout(() => stop.abort(), 100);
  assert.deepEqual(await second, {turn, status: 'working'});
  w.provider.go();
  await w.sessions.wait(row.session, turn);
});

test('an unused process ends, and the session goes on in a new one', async t => {
  const w = await setup(t, {idleMs: 200}), row = await w.create();
  await w.run(row, 'my word is QUINCE');
  await until('the end of the process', () => w.sessions.loaded === 0);
  assert.equal((await w.run(row, 'again')).output, 're:again');
  assert.equal(w.started.length, 2);
  assert.match(JSON.stringify(w.provider.requests.at(-1).messages), /QUINCE/);
});

test('settings count from the next turn', async t => {
  const w = await setup(t), row = await w.create({settings: {cwd: '/tmp', model: 'claude-opus-5-6', instructions: 'SPEAK-LATIN'}});
  await w.run(row, 'one');
  assert.match(JSON.stringify(w.provider.requests.at(-1).system), /SPEAK-LATIN/);
  await w.sessions.set(row, {model: 'claude-sonnet-5-6', effort: 'low'});
  await w.run(row, 'two');
  const last = w.provider.requests.at(-1);
  assert.equal(last.model, 'claude-sonnet-5-6');
  assert.match(JSON.stringify(last), /"effort":"low"/);
  assert.match(JSON.stringify(last.system), /SPEAK-LATIN/);
  assert.match(JSON.stringify(last.messages), /one/);
  await w.sessions.rename(row, 'Name');
  assert.equal(w.index.get(row.session).title, 'Name');
});

test('the text of a chat is no command and no file', async t => {
  const w = await setup(t), row = await w.create();
  for (const text of ['/clear', '/compact', '!touch /tmp/bang', '#remember', '@/etc/passwd']) assert.equal((await w.run(row, text)).output, `re:${text}`);
  assert.doesNotMatch(JSON.stringify(w.provider.requests), /root:x/);
  assert.ok(!existsSync('/tmp/bang'));
});

test('a model that the account does not have is replaced for the turn', async t => {
  const w = await setup(t), answer = w.provider.answer, asked = [];
  let gone = true;
  w.provider.answer = (body, last) => { asked.push(body.model); return gone && body.model === 'claude-gone-1' ? {status: 404, type: 'not_found_error', message: 'model: claude-gone-1'} : answer(body, last); };
  const row = await w.create({settings: {cwd: '/tmp', model: 'claude-gone-1'}}), r = await w.run(row, 'hello');
  assert.deepEqual([r.status, r.output], ['completed', 're:hello'], JSON.stringify([r, asked]));
  assert.equal(w.index.get(row.session).settings.model, 'claude-gone-1');
  gone = false;
  await w.run(row, 'again');
  assert.equal(asked.at(-1), 'claude-gone-1');
});

test('a picture reaches the model', async t => {
  const w = await setup(t), row = await w.create();
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  await w.run(row, [{type: 'text', text: 'look'}, {type: 'image', url: `data:image/png;base64,${png}`}]);
  assert.match(JSON.stringify(w.provider.requests.at(-1).messages), /"type":"image"/);
  await assert.rejects(w.run(row, [{type: 'image', url: 'https://example.com/a.png'}]), code('invalid_input'));
});

test('a deleted session leaves nothing', async t => {
  const w = await setup(t), row = await w.create(), other = await w.create();
  await w.run(other, 'stays');
  await w.send(row, 'sh sleep 20');
  await until('the command', () => w.sessions.running(row.session).length);
  await w.sessions.delete(row);
  assert.equal(w.index.get(row.session), null);
  assert.deepEqual(readdirSync(join(w.home, 'sessions')), [other.session]);
  assert.deepEqual(w.turns(row).at(-1).status, 'interrupted');
  assert.equal(w.events.at(-1).change, 'deleted');
  await assert.rejects(w.send(row, 'x'), code('agent.session_not_found'));
});

test('the account runs only so many turns at once', async t => {
  const w = await setup(t, {limits: {maxActiveTurns: 1}}), a = await w.create(), b = await w.create();
  const {turn} = await w.send(a, 'wait');
  await until('the model', () => w.provider.waiting());
  await assert.rejects(w.send(b, 'x'), code('agent.busy'));
  assert.deepEqual(await w.send(a, 'more'), {turn, started: false});
  w.provider.go();
  await until('the end', () => !w.index.get(a.session).turn);
  assert.equal((await w.run(b, 'now')).status, 'completed');
});

test('a session that is too large takes no message', async t => {
  const w = await setup(t, {limits: {maxSessionSize: 100}}), row = await w.create();
  await w.run(row, 'one');
  await assert.rejects(w.send(row, 'two'), code('agent.session_too_large'));
});

test('a process that dies fails its turn, and the next message starts another', async t => {
  const children = [], w = await setup(t, {onSpawn: child => children.push(child)}), row = await w.create();
  await w.run(row, 'my word is QUINCE');
  const {turn} = await w.send(row, 'sh sleep 20');
  await until('the command', () => w.sessions.running(row.session).length);
  children[0].kill('SIGKILL');
  const r = await w.sessions.wait(row.session, turn);
  assert.equal(r.status, 'failed');
  assert.ok(r.error);
  assert.equal((await w.run(row, 'again')).output, 're:again');
  assert.match(JSON.stringify(w.provider.requests.at(-1).messages), /QUINCE/);
});

test('a turn that ran when the APP died is told as failed at the next start', async t => {
  const first = await setup(t), row = await first.create();
  const {turn} = await first.send(row, 'wait');
  await until('the model', () => first.provider.waiting());
  await first.sessions.stop();
  assert.equal(first.index.get(row.session).turn, turn);
  const again = await setup(t, {home: first.home, provider: first.provider});
  again.sessions.recover();
  assert.deepEqual(again.events.map(e => [e.name, e.turn, e.status]), [['session.turn', turn, 'failed'], ['session.turn.output', turn, 'failed']]);
  assert.equal((await again.run(row, 'back')).output, 're:back');
});

test('a closed lease deletes its sessions, a suspended one stops them', async t => {
  const w = await setup(t), row = await w.create();
  const {turn} = await w.send(row, 'wait');
  await until('the model', () => w.provider.waiting());
  w.leases.L1 = new MethodError('lease_suspended', 'suspended');
  await w.sessions.leaseSuspended('L1');
  assert.equal((await w.sessions.wait(row.session, turn)).status, 'interrupted');
  await assert.rejects(w.send(row, 'x'), code('lease_suspended'));
  assert.ok(w.index.get(row.session));
  await w.sessions.leaseClosed('L1');
  assert.equal(w.index.get(row.session), null);
});

test('a session whose lease closes while it is made does not stay', async t => {
  let asked = 0;
  const w = await setup(t, {readLease: async () => { if (++asked === 2) throw new MethodError('lease_revoked', 'closed'); }});
  await assert.rejects(w.create(), code('lease_revoked'));
  assert.equal(w.index.list({}).rows.length, 0);
});
