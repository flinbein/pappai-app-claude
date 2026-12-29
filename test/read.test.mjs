import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SessionIndex } from '@flinbein/pappai-agent-kit/sessions';
import { createReads } from '../src/read.mjs';
import { setup, test, until } from './helpers.mjs';
import { absorbed, assistant, call, compacted, jsonl, noise, prompt, refused, result, says, stopped, thinks, user } from './transcript.mjs';

function world(t) {
  const home = mkdtempSync(join(tmpdir(), 'claude-read-')), index = new SessionIndex(join(home, 'sessions.sqlite'));
  t.after(() => index.close());
  const running = new Map(), usage = new Map(), path = id => join(home, `${id}.jsonl`), known = new Set();
  const read = createReads({index, transcript: s => known.has(s) ? path(s) : null, running: s => running.get(s) ?? [], usage: s => usage.get(s) ?? null});
  let n = 0;
  const start = (rows, fields = {}) => { const id = `S${++n}`; index.add({session: id, lease: 'L', state: {}, ...fields}); if (rows) { known.add(id); writeFileSync(path(id), jsonl(rows)); } return id; };
  const append = (id, ...rows) => { known.add(id); appendFileSync(path(id), jsonl(rows)); };
  return {read, index, running, usage, start, append, path, row: id => index.get(id), history: (id, page = {}) => read.history(index.get(id), page), turn: (id, turn) => read.turn(index.get(id), turn)};
}
const texts = page => page.items.map(i => i.text ?? i.name);

test('what the agent did is shown without its output, what it thought is not shown', async t => {
  const w = world(t);
  const id = w.start([noise(), prompt('T1', [{type: 'text', text: 'a'}, {type: 'image', source: {}}, {type: 'text', text: 'b'}]), user('[Image: source: /x]', {isMeta: true, turnCompanion: true}),
    thinks('SECRET THOUGHT'), says('on it', true), call('c1', 'Bash', {command: 'SECRET COMMAND'}), call('c2', 'Write', {file_path: '/a'}), call('c3', 'Edit', {file_path: '/b'}), call('c4', 'mcp__github__search', {}),
    result('c1', 'SECRET OUTPUT', {is_error: true}), result('c2', 'x', {toolUseResult: {type: 'create', filePath: '/a'}}), result('c3', 'x', {toolUseResult: {filePath: '/b'}}), result('c4'),
    absorbed('M2', 'and this'), absorbed('N', 'a task ended', 'task-notification'), {...says('from a subagent'), isSidechain: true}, says('done')]);
  const {items, turns} = await w.history(id);
  assert.deepEqual(items.map(({id, turn, time, ...rest}) => rest), [
    {status: 'completed', kind: 'message', role: 'user', text: 'a\nb'},
    {status: 'completed', kind: 'message', role: 'assistant', text: 'on it'},
    {status: 'failed', kind: 'tool', name: 'Bash'},
    {status: 'completed', kind: 'tool', name: 'Write', files: [{path: '/a', change: 'added'}]},
    {status: 'completed', kind: 'tool', name: 'Edit', files: [{path: '/b', change: 'modified'}]},
    {status: 'completed', kind: 'tool', name: 'github.search'},
    {status: 'completed', kind: 'message', role: 'user', text: 'and this'},
    {status: 'completed', kind: 'message', role: 'assistant', text: 'done', final: true},
  ]);
  assert.ok(items.every(i => i.turn === 'T1' && i.id && typeof i.time === 'number'));
  assert.deepEqual([items[0].id, items[2].id, items[6].id, new Set(items.map(i => i.id)).size], ['T1', 'c1', 'M2', 8]);
  assert.deepEqual([Object.keys(turns), turns.T1.status], [['T1'], 'completed']);
});

test('commands of the terminal are not messages, and one that starts a turn is', async t => {
  const w = world(t), local = text => user(text, {message: {role: 'user', content: text}, promptSource: undefined});
  const id = w.start([prompt('T1', 'hi'), says('hello'), user('x', {isMeta: true, rowSource: 'harness', promptSource: undefined}), local('<command-name>/model</command-name>\n<command-message>model</command-message>'), local('<local-command-stdout>ok</local-command-stdout>'),
    {...local('<bash-input> npm login</bash-input>'), uuid: 'T2'}, local('<bash-stdout>SECRET</bash-stdout>'), says('I see'),
    {...local('<command-message>review is running</command-message>\n<command-name>/review</command-name>\n<command-args>now</command-args>'), uuid: 'T3'}, says('reviewed'),
    user('continue', {uuid: 'T4', isMeta: true, promptSource: 'system'}), says('continued')]);
  const {items, turns} = await w.history(id);
  assert.deepEqual(items.map(i => [i.turn, i.text]), [['T1', 'hi'], ['T1', 'hello'], ['T2', '! npm login'], ['T2', 'I see'], ['T3', '/review now'], ['T3', 'reviewed'], ['T4', 'continued']]);
  assert.deepEqual(Object.values(turns).map(x => x.status), Array(4).fill('completed'));
});

test('a compaction is an action, its summary is not shown, and the history before it stays', async t => {
  const w = world(t);
  const id = w.start([prompt('T1', 'one'), says('1'), prompt('T2', 'two'), compacted('auto'), says('2'), compacted('manual')]);
  const {items} = await w.history(id);
  assert.deepEqual(items.map(i => [i.kind, i.text ?? i.name]), [['message', 'one'], ['message', '1'], ['message', 'two'], ['action', 'compact'], ['message', '2'], ['action', 'compact']]);
  assert.equal(items[3].turn, 'T2');
  assert.notEqual(items[5].turn, 'T2');
});

test('pages in both directions lose nothing and repeat nothing', async t => {
  const w = world(t), turn = n => [prompt(`T${n}`, `m${n}`), noise(n * 40_000), call(`c${n}`, `tool${n}`), noise(), result(`c${n}`, 'x'.repeat(n * 50_000)), says(`re:m${n}`)];
  const id = w.start([1, 2, 3, 4].map(turn)), of = n => [`m${n}`, `tool${n}`, `re:m${n}`], all = [1, 2, 3, 4].flatMap(of);
  const owner = i => `T${(i.text ?? i.name).at(-1)}`;
  for (const limit of [1, 2, 5, 12, 50]) {
    const back = [], forth = [];
    for (let from = 'end'; from; ) { const p = await w.history(id, {from, direction: 'backward', limit}); assert.ok(p.items.length && p.items.length <= limit); back.unshift(...p.items); assert.deepEqual(Object.values(p.turns).map(x => x.status), Object.keys(p.turns).map(() => 'completed')); from = p.before; }
    for (let from = 'start', p; ; from = p.after) { p = await w.history(id, {from, limit}); if (!p.items.length) break; forth.push(...p.items); for (const i of p.items) assert.equal(p.turns[i.turn].status, 'completed'); }
    for (const items of [back, forth]) { assert.deepEqual(texts({items}), all, `by ${limit}`); assert.deepEqual(items.map(i => i.turn), items.map(owner)); }
  }
  const last = await w.history(id, {limit: 3}), middle = await w.history(id, {from: last.before, direction: 'backward', limit: 2});
  assert.deepEqual([texts(last), texts(middle)], [all.slice(9), all.slice(7, 9)]);
  assert.deepEqual(texts(await w.history(id, {from: middle.after, limit: 2})), all.slice(9, 11));
  const forward = await w.history(id, {from: 'start', limit: 4});
  assert.deepEqual([forward.before, texts(await w.history(id, {from: forward.after, direction: 'backward', limit: 2}))], [null, all.slice(2, 4)]);
  assert.deepEqual((await w.history(id, {from: last.after})).items, []);
  w.append(id, turn(5));
  assert.deepEqual(texts(await w.history(id, {from: last.after})), of(5));
  const seen = await w.history(id, {from: 'end', direction: 'forward'});
  assert.deepEqual(seen.items, []);
  w.append(id, turn(6));
  assert.deepEqual(texts(await w.history(id, {from: seen.after})), of(6));
});

test('a turn is found wherever its line lies', async t => {
  // Lines of every length around the size of a read, so that names fall on its edges.
  const w = world(t), rows = [], names = Array.from({length: 60}, (_, n) => `turn-${n}-${'n'.repeat(20)}`);
  names.forEach((name, n) => rows.push(prompt(name, 'x'.repeat(2 ** 20 / 27 + n * 13)), says(name), {type: 'last-prompt', promptUuid: name}, noise(n % 9 ? 0 : 600_000)));
  const id = w.start(rows);
  for (const name of names) assert.equal((await w.turn(id, name)).output, name);
});

test('a session without messages has a history that can be followed', async t => {
  const w = world(t), id = w.start(null);
  const empty = await w.history(id);
  assert.deepEqual([empty.items, empty.turns, empty.before], [[], {}, null]);
  assert.deepEqual((await w.history(id, {from: 'start'})).items, []);
  assert.deepEqual((await w.history(id, {from: 'start', direction: 'backward'})).items, []);
  w.append(id, prompt('T1', 'first'), says('ok'));
  assert.deepEqual(texts(await w.history(id, {from: empty.after})), ['first', 'ok']);
});

test('a cursor of another session or a broken one is refused', async t => {
  const w = world(t), a = w.start([prompt('T1', 'a'), says('a')]), b = w.start([prompt('T1', 'b'), says('b')]);
  const {after} = await w.history(a), made = (...x) => Buffer.from(JSON.stringify(x)).toString('base64url');
  for (const from of [after, 'x', '', made(), made(b, 'x'), made(b, -1), made(b, 5), made(b, 1.5), made(b, 1e9)]) await assert.rejects(w.history(b, {from}), {code: 'agent.invalid_cursor'}, from);
});

test('a line that was cut hides nothing else', async t => {
  const w = world(t), id = w.start([prompt('T1', 'a'), says('b')]);
  const half = JSON.stringify(says('never whole')).slice(0, 90);
  appendFileSync(w.path(id), half);
  const page = await w.history(id);
  assert.deepEqual(texts(page), ['a', 'b']);
  // The program that is started next goes on in the same line.
  w.append(id, says('lost'), prompt('T2', 'c'), says('d'));
  assert.deepEqual(texts(await w.history(id, {from: page.after})), ['c', 'd']);
  assert.deepEqual(texts(await w.history(id)), ['a', 'b', 'c', 'd']);
});

test('a running action follows the history and the cursor stays before it', async t => {
  const w = world(t), id = w.start([prompt('T1', 'a'), says('b'), prompt('T2', 'go'), call('c', 'Bash')]);
  w.index.update(id, {turn: 'T2'});
  w.running.set(id, [{turn: 'T2', id: 'c', name: 'Bash', input: {}, time: 5}]);
  const page = await w.history(id);
  assert.deepEqual(page.items.map(i => [i.kind, i.status]), [['message', 'completed'], ['message', 'completed'], ['message', 'completed'], ['tool', 'inProgress']]);
  assert.deepEqual([page.turns.T1.status, page.turns.T2.state, page.turns.T2.status], ['completed', 'working', undefined]);
  assert.deepEqual((await w.history(id, {from: page.after})).items.map(i => i.id), ['c']);
  assert.equal((await w.history(id, {from: 'start', limit: 1})).items.length, 1);
  // Its end is in the file, and the program has not told it yet.
  w.append(id, result('c'));
  assert.deepEqual((await w.history(id, {from: page.after})).items.map(i => [i.id, i.status]), [['c', 'completed']]);
});

test('a long text is cut so that a page fits into an answer', async t => {
  const w = world(t), id = w.start([prompt('T1', 'я'.repeat(300_000)), says('ok')]);
  const [short] = (await w.history(id, {from: 'start', limit: 100})).items, [whole] = (await w.history(id, {from: 'start', limit: 1})).items;
  assert.ok(short.truncated && Buffer.byteLength(short.text) <= 2 ** 21 / 100 && !short.text.includes('\ufffd'));
  assert.deepEqual([whole.truncated, whole.text.length], [undefined, 300_000]);
});

test('turns tell their state, their result and why they failed', async t => {
  const w = world(t), id = w.start([prompt('OK', 'a'), says('first', true), call('c', 'Bash'), result('c'), thinks('t'), says('the answer'), prompt('BAD', 'b'), refused('API Error: 400 bad thing'),
    prompt('STOP', 'c'), assistant({type: 'text', text: 'par'}, null), stopped({interruptedByCancel: true}), prompt('LATE', 'c'), says('said'), stopped(), prompt('LAST', 'e', {mergedSendUuids: ['FIRST', 'SECOND']}), says('merged'), prompt('CUT', 'd'), call('x', 'Bash'), prompt('DROPPED', 'f'), prompt('NOW', 'g')]);
  w.index.update(id, {turn: 'CUT'}); w.index.cut(id); w.index.update(id, {turn: 'NOW'});
  const {startedAt, endedAt, ...ok} = await w.turn(id, 'OK');
  assert.deepEqual(ok, {turn: 'OK', state: 'ended', status: 'completed', output: 'the answer'});
  assert.equal(endedAt - startedAt, 5000);
  const get = async turn => { const {status, error, output, state} = await w.turn(id, turn); return [state, status, error, output]; };
  assert.deepEqual(await get('BAD'), ['ended', 'failed', 'API Error: 400 bad thing', undefined]);
  assert.deepEqual(await get('STOP'), ['ended', 'interrupted', undefined, undefined]);
  assert.deepEqual(await get('LATE'), ['ended', 'interrupted', undefined, undefined]);
  assert.deepEqual(await get('FIRST'), ['ended', 'completed', undefined, 'merged']);
  assert.deepEqual((await get('CUT')).slice(0, 2), ['ended', 'failed']);
  assert.deepEqual(await get('DROPPED'), ['ended', 'interrupted', undefined, undefined]);
  assert.deepEqual(await get('NOW'), ['working', undefined, undefined, undefined]);
  for (const none of ['none', 'LAST', 'c', '', '"']) await assert.rejects(w.turn(id, none), {code: 'agent.turn_not_found'}, none);
  const page = await w.history(id);
  assert.deepEqual(Object.entries(page.turns).map(([k, v]) => [k, v.status ?? v.state]), [['OK', 'completed'], ['BAD', 'failed'], ['STOP', 'interrupted'], ['LATE', 'interrupted'], ['FIRST', 'completed'], ['CUT', 'failed'], ['DROPPED', 'interrupted'], ['NOW', 'working']]);
  // It was sent, and the program has not written it yet.
  w.index.update(id, {turn: 'NEW'});
  assert.deepEqual(await w.turn(id, 'NEW'), {turn: 'NEW', state: 'working'});
});

test('a summary names the session, its lease only for the list of a terminal', async t => {
  const w = world(t), id = w.start([prompt('T', 'x'), says('y')], {owner: 'P1', title: 'T', preview: 'p', settings: {model: 'm'}, mcpLease: 'M'});
  w.index.update(id, {state: {lastTurn: 'T9', usage: {tokens: 5, window: 100}, mcp: [{node: 'A', ok: true}], forkedFrom: 'F'}});
  const {createdAt, updatedAt, size, ...rest} = w.read.get(w.row(id));
  assert.deepEqual(rest, {session: id, title: 'T', preview: 'p', turn: {id: 'T9', state: 'ended'}, settings: {model: 'm'}, forkedFrom: 'F', lease: 'L', usage: {tokens: 5, window: 100}, mcp: [{node: 'A', ok: true}]});
  assert.ok(size > 100);
  assert.deepEqual(w.read.list({owner: 'P2'}), {sessions: []});
  const {sessions: [s]} = w.read.list({owner: 'P1'}), {sessions: [full]} = w.read.list({leases: true});
  assert.deepEqual(Object.keys(s).sort(), ['createdAt', 'preview', 'session', 'title', 'turn', 'updatedAt']);
  assert.deepEqual([full.session, full.lease, 'cwd' in full], [id, 'L', true]);
  w.usage.set(id, {tokens: 7, window: 9});
  assert.deepEqual(w.read.get(w.row(id)).usage, {tokens: 7, window: 9}, 'a loaded session knows better');
});

test('the history of the real program says the same as its events, and reading starts nothing', async t => {
  const w = await setup(t), s = await w.create(), read = createReads({index: w.index, transcript: x => w.sessions.transcript(x), running: x => w.sessions.running(x)});
  const ended = n => until(`${n} ends`, () => w.turns(s).filter(e => e.state === 'ended').length >= n), action = () => until('the action', () => w.sessions.running(s.session).length);
  await Promise.all(['one', 'two', 'three'].map(x => w.send(s, x)));
  await until('all three', async () => !w.index.get(s.session).turn && JSON.stringify(await read.history(w.index.get(s.session), {})).includes('three'));
  await w.send(s, 'sh sleep 1; echo SECRET'); await action();
  const during = await read.history(w.index.get(s.session), {});
  assert.deepEqual([during.items.at(-1).status, during.items.at(-1).name, during.turns[during.items.at(-1).turn].state], ['inProgress', 'Bash', 'working']);
  await w.send(s, 'and this');
  const before = w.turns(s).filter(e => e.state === 'ended').length;
  await ended(before + 1);
  await w.run(s, 'fail now'); await w.run(s, 'hi');
  await w.send(s, 'sh sleep 20'); await action(); await w.sessions.interrupt(s); await ended(before + 4);
  await w.sessions.stop();
  const outputs = w.events.filter(e => e.name === 'session.turn.output'), row = w.index.get(s.session), started = w.started.length;
  assert.equal(outputs.length, before + 4);
  for (const {name, session, ...event} of outputs) { const {state, startedAt, endedAt, ...got} = await read.turn(row, event.turn); assert.deepEqual(got, event); assert.ok(endedAt >= startedAt); }
  const {items, turns} = await read.history(row, {});
  assert.deepEqual(items.filter(i => i.role === 'user').map(i => i.text.trim()).join('|').replaceAll('\n', '|').replaceAll('||', '|'), 'one|two|three|sh sleep 1; echo SECRET|and this|fail now|hi|sh sleep 20');
  assert.deepEqual(items.filter(i => i.kind === 'tool').map(i => [i.name, i.status]), [['Bash', 'completed'], ['Bash', 'failed']]);
  assert.deepEqual(Object.keys(turns), outputs.map(o => o.turn));
  assert.equal(w.started.length, started);
});
