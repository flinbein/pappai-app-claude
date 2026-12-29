// How long the methods of a session take in a real pappai, by the size of the session. Fails when a read stops being cheap,
// prints the table of docs/dev/timing.md.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { appendFileSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { test, until, world } from './claude-world.ts';

const READS = 20, SIZES = [1, 10, 50];
const at = (list, q) => list.toSorted((a, b) => a - b)[Math.min(list.length - 1, Math.floor(list.length * q))];

/** A caller whose answers are timed when they arrive: the helper of the controller's tests looks every 20 ms. */
function clock(c, app) {
  const waiting = new Map();
  let n = 1_000_000;
  c.conn.out.push = m => { Array.prototype.push.call(c.conn.out, m); waiting.get(m.id)?.(m); return 0; };
  const once = async (method, input = {}) => {
    const id = ++n, t0 = performance.now();
    const m = await new Promise(resolve => { waiting.set(id, resolve); c.conn.conn.receive(Buffer.from(`${JSON.stringify({id, method: 'call', params: {node: app, method, input}})}\n`)); });
    const ms = performance.now() - t0;
    waiting.delete(id);
    assert.ok(!m.error, `${method}: ${JSON.stringify(m.error)}`);
    return {ms, result: m.result};
  };
  return {once, many: async (method, input, count = READS) => { const list = []; for (let i = 0; i < count; i++) list.push((await once(method, input)).ms); return list; }};
}

/** Lets a session grow to its size, with what a real one has: large answers of tools, records of the program and a compaction now and then. */
function grow(path, session, bytes) {
  const lines = readFileSync(path, 'utf8').trim().split('\n').map(l => JSON.parse(l)), {cwd, version, gitBranch} = lines.find(l => l.type === 'user');
  let parent = lines.findLast(l => l.uuid).uuid, size = 0, out = [], first = null, n = 0;
  const row = fields => { const uuid = randomUUID(); const r = {parentUuid: parent, isSidechain: false, uuid, timestamp: new Date().toISOString(), sessionId: session, cwd, version, gitBranch, userType: 'external', entrypoint: 'sdk-ts', ...fields}; parent = uuid; return r; };
  const user = (content, more) => row({type: 'user', message: {role: 'user', content}, ...more});
  const assistant = (content, stop_reason) => row({type: 'assistant', message: {id: `msg_${randomUUID()}`, type: 'message', role: 'assistant', model: 'claude-haiku-5-5', content: [content], stop_reason, stop_sequence: null, usage: {input_tokens: 10, output_tokens: 5}}});
  const push = r => { const l = JSON.stringify(r) + '\n'; size += Buffer.byteLength(l); out.push(l); return r; };
  while (size < bytes) {
    const {uuid} = push(user([{type: 'text', text: 'Next step'}], {promptSource: 'sdk', rowSource: 'local'}));
    first ??= uuid;
    for (let i = 0; i < 6; i++) {
      const id = `toolu_${randomUUID()}`;
      push(assistant({type: 'tool_use', id, name: 'Bash', input: {command: 'cat file'}}, 'tool_use'));
      push({type: 'api-request', sessionId: session, params: 'x'.repeat(1500)});
      push(user([{type: 'tool_result', tool_use_id: id, content: 'вывод '.repeat(300)}], {toolUseResult: {stdout: 'вывод '.repeat(300)}}));
    }
    push(assistant({type: 'text', text: 'слово '.repeat(400)}, 'end_turn'));
    if (++n % 20 === 0) {
      const logicalParentUuid = parent;
      push({...row({type: 'system', subtype: 'compact_boundary', content: 'Conversation compacted', level: 'info', isMeta: false, compactMetadata: {trigger: 'auto', preTokens: 100_000}}), parentUuid: null, logicalParentUuid});
      push(user('The summary', {isCompactSummary: true, isVisibleInTranscriptOnly: true}));
    }
  }
  appendFileSync(path, out.join(''));
  return first;
}

test('reads cost no more than a call whatever the size, a session starts within a second', {timeout: 100_000}, async t => {
  const w = await world(t, {plain: true, answer: (_, last) => { w?.provider.requests.splice(-1, 1, null); return last.includes('tool_result') ? {text: 'ran'} : last.includes('sleep') ? {call: {name: 'Bash', input: {command: 'sleep 50', description: 'x'}}} : {text: 'ok'}; }});
  const main = await w.main(), c = await w.caller('c', main, {network: true}), k = clock(c, main), rows = [], failures = [];
  const row = (...r) => rows.push(r);
  const long = await Promise.all(SIZES.map(async mib => {
    const session = await c.create();
    await c.run(session, 'hi');
    const projects = join(w.dir, 'main', '.pappai-claude', main, 'sessions', session, 'projects'), oldest = grow(join(projects, readdirSync(projects)[0], `${session}.jsonl`), session, mib * 2 ** 20);
    return {mib, session, oldest};
  }));
  const reads = async (state, sessions = long) => {
    const base = at(await k.many('agent.config.get', {}), 0.5);
    const measure = async (name, label, method, input) => {
      const list = await k.many(method, input), median = at(list, 0.5);
      row(state, name, label, median, at(list, 0.95));
      if (median > base + 100) failures.push(`${state}, ${name}, ${label}: ${Math.round(median)} ms, base ${Math.round(base)}`);
    };
    await measure('', 'agent.config.get (base)', 'agent.config.get', {});
    await measure('', 'session.list', 'agent.session.list', {});
    for (const {mib, session, oldest} of sessions) {
      const {result: page} = await k.once('agent.session.history', {session, limit: 50});
      assert.equal(page.items.length, 50);
      const m = (label, method, input) => measure(`${mib} MiB`, label, method, {session, ...input});
      await m('session.get', 'agent.session.get');
      await m('history, end', 'agent.session.history', {limit: 50});
      await m('history, next page', 'agent.session.history', {from: page.before, direction: 'backward', limit: 50});
      await m('history, start', 'agent.session.history', {from: 'start', limit: 50});
      await m('turn.get, newest', 'agent.session.turn.get', {turn: page.items.at(-1).turn});
      await m('turn.get, oldest', 'agent.session.turn.get', {turn: oldest});
    }
  };
  await reads('at rest');
  const made = [], sent = [], again = [], removed = [];
  for (let i = 0; i < 5; i++) {
    const {ms, result: {session}} = await k.once('agent.session.create', {lease: c.lease, settings: {cwd: c.project}});
    made.push(ms);
    for (const list of [sent, again]) {
      const before = c.events('agent.session.turn.output').length;
      list.push((await k.once('agent.session.send', {session, input: 'hi'})).ms);
      await until('the turn', () => c.events('agent.session.turn.output').length > before);
    }
    removed.push((await k.once('agent.session.delete', {session})).ms);
  }
  for (const [label, list] of Object.entries({'session.create': made, 'session.send, first': sent, 'session.send, next': again, 'session.delete': removed})) {
    row('at rest', '', label, at(list, 0.5), at(list, 0.95));
    if (at(list, 0.5) > 1000) failures.push(`${label}: ${Math.round(at(list, 0.5))} ms`);
  }
  const other = await c.create();
  await c.call('agent.session.send', {session: other, input: 'sleep'});
  await reads('during a turn', long.slice(-1));
  await c.call('agent.session.interrupt', {session: other});
  await w.own(main, '$.lifecycle.stop');
  await w.own(main, '$.lifecycle.start');
  await until('the account', async () => (await w.own(main, 'agent.status')).account.state === 'ok');
  await reads('after a restart');
  // The program reads the whole file before it answers.
  for (const {mib, session} of long) row('after a restart', `${mib} MiB`, 'session.run, first', ...Array(2).fill((await k.once('agent.session.run', {session, input: 'hi'})).ms));
  console.log(['| State | Session | Method | Median, ms | p95, ms |', '|---|---|---|---:|---:|', ...rows.map(([s, way, m, a, b]) => `| ${s} | ${way} | \`${m}\` | ${a.toFixed(1)} | ${b.toFixed(1)} |`)].join('\n'));
  assert.deepEqual(failures, []);
});
