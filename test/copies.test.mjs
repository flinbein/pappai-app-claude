import assert from 'node:assert/strict';
import { readdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { spawnMcp } from '@flinbein/pappai-agent-kit/bridge';
import { MethodError } from '@flinbein/pappai-agent-kit/runtime';
import { createReads } from '../src/read.mjs';
import { access, setup, sleep, test, until } from './helpers.mjs';

const code = expected => e => { assert.equal(e.code, expected, e.stack); return true; };
const readsOf = w => createReads({index: w.index, transcript: s => w.sessions.transcript(s)});
const folders = w => { try { return readdirSync(join(w.home, 'sessions')); } catch { return []; } };
const asked = w => JSON.stringify(w.provider.requests.at(-1));
const settings = {model: 'claude-haiku-5-5'};
/** Answers the request for a summary, and everything else as usual. */
function summarises(w) {
  const usual = w.provider.answer;
  w.provider.answer = (request, last) => /Write a summary (from which|that hands)|create a detailed summary/.test(JSON.stringify(request.messages.slice(-3))) ? {text: 'SUMMARY'} : usual(request, last);
}

test('a fork takes the history up to a turn, the lease and the owner, and turns keep their IDs', async t => {
  const w = await setup(t), row = await w.create({owner: 'P1', title: 'Old', settings: {cwd: w.project, ...settings, instructions: 'FIRST RULE'}});
  const one = await w.run(row, 'one'), two = await w.run(row, 'two');
  const {session, mcp} = await w.sessions.fork(w.index.get(row.session), {turn: one.turn, title: 'New', settings: {instructions: 'SECOND RULE', effort: 'low'}, access}), fork = w.index.get(session);
  assert.deepEqual([mcp, fork.owner, fork.lessor, fork.lease, fork.title, fork.preview, fork.state.forkedFrom, fork.settings.effort, fork.state.lastTurn], [[], 'P1', 'ann', 'L1', 'New', 'one', row.session, 'low', one.turn]);
  assert.deepEqual(w.events.at(-1), {name: 'sessions.changed', session, change: 'created'});
  assert.equal((await readsOf(w).turn(fork, one.turn)).output, 're:one');
  await assert.rejects(readsOf(w).turn(fork, two.turn), code('agent.turn_not_found'));
  assert.equal((await w.run(fork, 'three')).output, 're:three');
  const seen = asked(w);
  assert.ok(seen.includes('FIRST RULE') && seen.includes('SECOND RULE') && seen.includes('re:one') && !seen.includes('re:two'));
  await assert.rejects(w.sessions.fork(row, {turn: 'nope', access}), code('agent.turn_not_found'));
  assert.equal(folders(w).length, 2);
  await w.sessions.delete(row);
  assert.equal((await w.run(fork, 'four')).output, 're:four');
  assert.equal((await readsOf(w).history(fork, {})).items.length, 6);
});

test('a whole fork in another folder, of a session without messages, and beside a running turn', async t => {
  const w = await setup(t), row = await w.create();
  const empty = (await w.sessions.fork(row, {access})).session;
  assert.equal((await w.run(w.index.get(empty), 'first')).output, 're:first');
  await w.run(row, 'one');
  const {turn} = await w.send(row, 'wait two');
  await until('the model', () => w.provider.waiting());
  await assert.rejects(w.sessions.fork(w.index.get(row.session), {turn, access}), code('agent.busy'));
  const {session} = await w.sessions.fork(w.index.get(row.session), {settings: {cwd: '/tmp'}, access});
  assert.equal((await w.run(w.index.get(session), 'three')).output, 're:three');
  assert.ok(asked(w).includes('re:one') && !asked(w).includes('wait two'));
  w.provider.go();
  assert.equal((await w.sessions.wait(row.session, turn)).output, 're:wait two');
});

test('a compaction is a turn that is named at once, and the history stays', async t => {
  const w = await setup(t), row = await w.create();
  summarises(w);
  await w.run(row, 'one'); await w.run(row, 'two');
  const {turn} = await w.sessions.compact(row, {access});
  assert.equal(w.index.get(row.session).turn, turn);
  await assert.rejects(w.sessions.compact(row, {access}), code('agent.busy'));
  assert.deepEqual(await w.sessions.wait(row.session, turn), {turn, status: 'completed'});
  await sleep(300);
  assert.equal(w.turns(row).length, 6);
  const now = w.index.get(row.session), reads = readsOf(w), {items, turns} = await reads.history(now, {});
  assert.deepEqual(items.map(i => i.text ?? i.name), ['one', 're:one', 'two', 're:two', 'compact']);
  assert.deepEqual([items.at(-1).turn, turns[turn].status, (await reads.turn(now, turn)).status], [turn, 'completed', 'completed']);
  // The model also reads that the command was run.
  assert.match((await w.run(row, 'three')).output, /three$/);
  assert.ok(asked(w).includes('SUMMARY') && !asked(w).includes('re:one'));
  const {session} = await w.sessions.fork(now, {turn, access});
  assert.equal((await reads.turn(w.index.get(session), turn)).status, 'completed');
  assert.match((await w.run(w.index.get(session), 'four')).output, /four$/);
  assert.ok(asked(w).includes('SUMMARY') && !asked(w).includes('re:three'));
});

test('a message during a compaction begins the next turn, and an empty session has nothing to compact', async t => {
  const w = await setup(t), row = await w.create(), {answer} = w.provider;
  const nothing = await w.sessions.compact(row, {access}), {status, error} = await w.sessions.wait(row.session, nothing.turn);
  assert.equal(status, 'failed');
  assert.match(error, /compact/i);
  await w.run(row, 'one');
  const gate = Promise.withResolvers();
  w.provider.answer = async (request, last) => { if (/create a detailed summary/.test(last)) { await gate.promise; return {text: 'SUMMARY'}; } return answer(request, last); };
  const {turn} = await w.sessions.compact(row, {access});
  assert.deepEqual(await w.send(row, 'two'), {turn, started: false});
  gate.resolve();
  assert.equal((await w.sessions.wait(row.session, turn)).status, 'completed');
  await until('the message', () => w.turns(row).at(-1).status === 'completed' && w.events.findLast(e => e.name === 'session.turn.output').output?.endsWith('two'));
});

test('a summary is written beside the session, also while a turn runs', async t => {
  const w = await setup(t), row = await w.create({settings: {cwd: w.project, ...settings, instructions: 'MY RULE'}});
  summarises(w);
  assert.equal(await w.sessions.handoff(row), 'SUMMARY');
  await w.run(row, 'sh echo made');
  const {turn} = await w.send(row, 'wait');
  await until('the model', () => w.provider.waiting());
  await sleep(300);
  const events = w.events.length;
  assert.equal(await w.sessions.handoff(w.index.get(row.session)), 'SUMMARY');
  assert.ok(w.provider.seen.length && /ran:made/.test(asked(w)) && !/MY RULE|"wait"/.test(asked(w)), asked(w).slice(0, 2000));
  assert.deepEqual([w.events.length, folders(w)], [events, [row.session]]);
  w.provider.go();
  assert.equal((await w.sessions.wait(row.session, turn)).output, 're:wait');
});

test('one task leaves nothing behind and announces nothing', async t => {
  const w = await setup(t), run = (input, more) => w.sessions.execute({input, lease: 'L1', settings: {...settings, instructions: 'RULE'}, access, ...more});
  assert.deepEqual(await run('q'), {output: 're:q'});
  assert.match(asked(w), /RULE/);
  assert.equal((await run('sh echo hi')).output, 'ran:hi');
  assert.deepEqual([folders(w), w.events, w.index.list({}).rows.length], [[], [], 0]);
  await assert.rejects(run('fail'), e => e.code === 'agent.turn_failed' && /the model refused/.test(e.message));
  w.provider.answer = () => ({status: 400, message: 'prompt is too long: 250000 tokens > 200000 maximum'});
  await assert.rejects(run('long'), code('agent.input_too_large'));
  assert.deepEqual(folders(w), []);
});

test('a result schema reaches the model and the result is data', async t => {
  const w = await setup(t), schema = {type: 'object', properties: {n: {type: 'integer'}}, required: ['n'], additionalProperties: false};
  w.provider.answer = request => request.messages.some(m => JSON.stringify(m).includes('tool_result')) ? {text: 'done'} : {call: {name: 'StructuredOutput', input: {n: 5}}};
  for (const lease of ['L1', undefined]) assert.deepEqual(await w.sessions.execute({input: 'q', lease, settings, access, resultSchema: schema}), {output: {n: 5}});
  assert.deepEqual(w.provider.requests[0].tools.find(x => x.name === 'StructuredOutput').input_schema.properties, schema.properties);
});

test('a task without a lease has no tools but those of the connections', async t => {
  const FAKE = fileURLToPath(new URL('fake-mcp.mjs', import.meta.url));
  const w = await setup(t, {connect: () => spawnMcp(process.execPath, [FAKE, 'GitHub'])}), given = {mcpLease: 'M', mcp: [{node: 'A'}], pappai: true};
  const {output} = await w.sessions.execute({input: 'tool mcp__github__whoami {}', settings, access: given});
  assert.match(output, /GitHub 1/);
  assert.deepEqual(w.provider.requests[0].tools.map(x => x.name).filter(n => !n.startsWith('mcp__github__') && n !== 'DeferredToolPlaceholder'), []);
  assert.doesNotMatch(asked(w), /`pappai` tools/);
});

test('a task ends with its caller, its lease and the APP, and counts among the turns', async t => {
  const w = await setup(t, {limits: {maxActiveTurns: 1}}), abort = new AbortController();
  const wait = more => w.sessions.execute({input: 'wait', lease: 'L1', settings, access, ...more}).then(() => null, e => e.code);
  const waiting = async () => { await until('the model', () => w.provider.waiting()); };
  let task = wait({signal: abort.signal});
  await waiting();
  await assert.rejects(w.sessions.execute({input: 'q', lease: 'L1', settings, access}), code('agent.busy'));
  abort.abort();
  assert.equal(await task, 'agent.turn_failed');
  w.provider.go();
  task = wait(); await waiting(); await w.sessions.leaseClosed('L1');
  assert.equal(await task, 'lease_revoked');
  w.provider.go();
  task = wait(); await waiting(); await w.sessions.stop();
  assert.equal(await task, 'account_unavailable');
  assert.deepEqual(folders(w), []);
});

test('a fork whose lease closes meanwhile does not stay', async t => {
  const w = await setup(t), row = await w.create();
  await w.run(row, 'one');
  let asks = 0;
  Object.defineProperty(w.leases, 'L1', {get: () => ++asks > 1 ? new MethodError('lease_revoked', 'closed') : undefined});
  await assert.rejects(w.sessions.fork(row, {access}), code('lease_revoked'));
  assert.deepEqual([w.index.list({}).rows.length, folders(w)], [1, [row.session]]);
});
