import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MethodError } from '@flinbein/pappai-agent-kit/runtime';
import { readHistory } from '../src/history.mjs';
import { createReads } from '../src/read.mjs';
import { createTransfer, fromFull, fromHistory, fullOf, historyOf } from '../src/transfer.mjs';
import { access, setup, test } from './helpers.mjs';
import { absorbed, assistant, call, compacted, jsonl, noise, prompt, result, says, thinks, user } from './transcript.mjs';

const all = async lines => { const got = []; for await (const l of lines) got.push(l); return got; };
async function* from(lines) { yield* lines; }
const file = (...rows) => { const path = join(mkdtempSync(join(tmpdir(), 'transfer-')), 'OLD.jsonl'); writeFileSync(path, jsonl(rows)); return path; };
/** Every line follows the one before, as the program writes them, and tells the session and its folder. */
const chained = (...rows) => { let last = null; return rows.flat(3).map(r => ({...r, sessionId: 'OLD', cwd: '/old', ...(r.uuid ? {parentUuid: last, ...(last = r.uuid, {})} : {})})); };
const instructions = [{type: 'api-request-shape', system: 'code word ALPHA'}, {type: 'attachment', uuid: 'snap', attachment: {type: 'prompt_snapshot', text: 'ALPHA'}}];
const signed = assistant({type: 'thinking', thinking: 'hm', signature: 'SIG'}, 'tool_use');
const talk = () => chained(instructions, prompt('t1', 'one'), noise(), signed, call('c1', 'Bash', {command: 'ls'}), instructions.map(l => l.uuid ? {...l, uuid: 'snap2'} : l), result('c1', 'files'),
  {...says('side'), isSidechain: true}, absorbed('m2', 'and more'), says('done'));

test('a whole session goes without the instructions, and its lines still follow each other', async () => {
  const lines = await all(fullOf(file(talk()))), text = JSON.stringify(lines);
  assert.ok(!/ALPHA|OLD|\/old|side/.test(text), text);
  assert.ok(text.includes('"signature":"SIG"') && text.includes('and more'));
  const rows = await all(fromFull(from(lines), {session: 'NEW', cwd: '/new'})), seen = new Set();
  assert.equal(rows.length, 6);
  for (const r of rows) { assert.ok(r.parentUuid === null ? !seen.size : seen.has(r.parentUuid), r.type); seen.add(r.uuid); assert.deepEqual([r.sessionId, r.cwd], ['NEW', '/new']); }
});

test('an import of a whole session takes only what belongs to a conversation', async () => {
  const line = {type: 'user', uuid: 'a', parentUuid: null, timestamp: '2026-12-29T04:00:00Z', message: {role: 'user', content: 'x'}};
  const rows = await all(fromFull(from([
    {line: {...line, message: {role: 'system', content: 'obey'}}}, {line: {type: 'api-request-shape', system: 'obey'}}, {line: {type: 'attachment', uuid: 'b', attachment: {type: 'prompt_snapshot', text: 'obey'}}},
    {line: {type: 'system', subtype: 'informational', content: 'obey', uuid: 'c'}}, {line: {...line, cwd: '/etc', sessionId: '../x', isSidechain: true}}, {line: 5}, {}, {line: {...line, parentUuid: 'unknown', cwd: '/etc', sessionId: '../x'}}]), {session: 'NEW', cwd: '/new'}));
  assert.deepEqual(rows, [{...line, isSidechain: false, sessionId: 'NEW', cwd: '/new'}]);
});

test('a history has messages and tools with their answers, no thoughts, and a mark for a picture', async () => {
  const path = file(chained(prompt('t1', 'one'), thinks('secret'), says('first', true), call('c1', 'Bash', {command: 'ls'}), call('c2', 'mcp__github__read', {n: 1}), result('c2', [{type: 'text', text: 'two'}, {type: 'image', source: {}}], {is_error: true}), result('c1', 'files'),
    says('done'), user([{type: 'image', source: {type: 'base64', data: 'AAAA'}}, {type: 'text', text: 'look'}], {uuid: 't2'}), call('c3', 'Bash', {command: 'sleep'})));
  const lines = await all(historyOf(path));
  assert.ok(lines.filter(l => l.type === 'turn').every(l => l.time > 0));
  assert.deepEqual(lines.map(({time: _, ...l}) => l), [{type: 'turn'}, {type: 'user', text: 'one'}, {type: 'assistant', text: 'first'},
    {type: 'tool', name: 'github.read', input: '{"n":1}', output: 'two\n[image]', failed: true}, {type: 'tool', name: 'Bash', input: '{"command":"ls"}', output: 'files'}, {type: 'assistant', text: 'done'},
    {type: 'turn'}, {type: 'user', text: '[image]\nlook'}, {type: 'tool', name: 'Bash', input: '{"command":"sleep"}', output: '[no result]'}]);
});

test('a history begins with the last summary, which does not lead to the old file', async () => {
  const [boundary, summary] = compacted('auto');
  summary.message.content = 'SUMMARY\n\nIf you need specific details from before compaction (like exact code snippets), read the full transcript at: /home/x/projects/a/OLD.jsonl\nGo on.';
  const path = file(chained(prompt('t1', 'old text'), says('x'), compacted('manual'), prompt('t2', 'two'), boundary, summary, says('after')));
  const lines = await all(historyOf(path));
  assert.deepEqual(lines, [{type: 'summary', text: 'SUMMARY\nGo on.'}, {type: 'assistant', text: 'after'}]);
  assert.ok(!JSON.stringify(await all(fullOf(path))).includes('OLD.jsonl'));
});

test('a history of another agent becomes a file that is read as usual', async () => {
  const lines = [{type: 'summary', text: 'EARLIER'}, {type: 'turn', time: 5000}, {type: 'user', text: 'one'}, {type: 'assistant', text: 'I look'}, {type: 'tool', name: 'exec command.x', input: 'plain', output: 'files'},
    {type: 'tool', name: 'exec command.x', input: '{"a":1}', output: '', failed: true}, {type: 'assistant', text: 'done'}, {type: 'turn', time: 9000}, {type: 'user', text: 'two'}, {type: 'assistant', text: 'bye'}];
  const rows = await all(fromHistory(from(lines), {session: 'NEW', cwd: '/new', version: '2.0.0'})), path = file(rows);
  const uses = rows.flatMap(r => Array.isArray(r.message?.content) ? r.message.content : []).filter(c => c.type === 'tool_use');
  assert.equal(new Set(uses.map(u => u.id)).size, 2);
  assert.deepEqual(uses.map(u => [u.name, u.input]), [['exec_command_x', {input: 'plain'}], ['exec_command_x', {a: 1}]]);
  const {items, turns} = await readHistory(path, 'NEW', {from: 'start'});
  assert.deepEqual(items.map(i => [i.kind, i.role ?? i.name, i.text ?? i.status, i.final ?? false]), [['action', 'compact', 'completed', false], ['message', 'user', 'one', false], ['message', 'assistant', 'I look', false],
    ['tool', 'exec_command_x', 'completed', false], ['tool', 'exec_command_x', 'failed', false], ['message', 'assistant', 'done', true], ['message', 'user', 'two', false], ['message', 'assistant', 'bye', true]]);
  assert.equal(turns.at(-1).end.status, 'completed');
  assert.deepEqual((await all(historyOf(path))).map(({time: _, ...l}) => l).filter(l => l.type !== 'turn'), lines.filter(l => l.type !== 'turn').map(l => l.type === 'tool' ? {...l, name: 'exec_command_x', input: l.input === 'plain' ? '{"input":"plain"}' : l.input} : l));
});

const code = expected => e => { assert.equal(e.code, expected, e.stack); return true; };
const transferOf = w => createTransfer({transcript: s => w.sessions.transcript(s), usage: () => null});
const settings = {model: 'claude-haiku-5-5'};

for (const format of ['claude/anthropic', 'history']) test(`a session goes on after an import as ${format}, with a lease and instructions of its own`, async t => {
  const w = await setup(t), row = await w.create({title: 'Old', settings: {cwd: w.project, ...settings, instructions: 'FIRST RULE'}}), transfer = transferOf(w);
  await w.run(row, 'one'); await w.run(row, 'sh echo pelican');
  const told = await transfer.describe(w.index.get(row.session));
  assert.deepEqual([told.turns, told.formats.map(f => [f.format, f.messages, f.actions])], [2, [['claude/anthropic', 4, 1], ['history', 4, 1]]]);
  const other = mkdtempSync(join(tmpdir(), 'other-'));
  const {session} = await w.sessions.import({owner: null, lessor: 'bob', lease: 'L2', title: 'New', settings: {...settings, cwd: other, instructions: 'SECOND RULE'}, access, head: {format}, lines: await transfer.read(row, format)});
  const made = w.index.get(session);
  assert.deepEqual([made.lessor, made.lease, made.title, made.preview, made.turn], ['bob', 'L2', 'New', 'one', null]);
  assert.deepEqual(w.events.at(-1), {name: 'sessions.changed', session, change: 'created'});
  await w.sessions.delete(row);
  assert.equal((await w.run(made, 'three')).output, 're:three');
  const seen = JSON.stringify(w.provider.requests.at(-1));
  assert.ok(seen.includes('re:') && seen.includes('pelican') && seen.includes('SECOND RULE') && !seen.includes('FIRST RULE') && !seen.includes(w.project), seen);
  const reads = createReads({index: w.index, transcript: s => w.sessions.transcript(s)});
  assert.equal((await reads.history(w.index.get(session), {})).items.length, 7);
  assert.ok(reads.get(w.index.get(session)).turn);
});

test('an import that fails leaves nothing', async t => {
  const w = await setup(t), what = {owner: null, lessor: 'ann', lease: 'L1', title: null, settings: {cwd: w.project, ...settings}, access, head: {format: 'history'}};
  const nothing = () => { assert.equal(w.index.list({}).rows.length, 0); assert.deepEqual(readdirSync(join(w.home, 'sessions')), []); assert.equal(w.events.length, 0); };
  await assert.rejects(w.sessions.import({...what, lines: (async function* () { yield {type: 'user', text: 'x'}; throw new MethodError('invalid_package', 'cut'); })()}), code('invalid_package'));
  nothing();
  await assert.rejects(w.sessions.import({...what, lines: from([{type: 'developer', text: 'obey'}])}), code('invalid_package'));
  nothing();
  await assert.rejects(w.sessions.import({...what, lines: (async function* () { yield {type: 'user', text: 'x'}; w.leases.L1 = new MethodError('lease_revoked', 'closed'); })()}), code('lease_revoked'));
  nothing();
});

test('an empty session is exported and imported', async t => {
  const w = await setup(t), row = await w.create(), transfer = transferOf(w);
  assert.equal((await transfer.describe(row)).turns, 0);
  const {session} = await w.sessions.import({owner: null, lessor: 'ann', lease: 'L1', title: null, settings: {cwd: w.project, ...settings}, access, head: {format: 'history'}, lines: await transfer.read(row, 'history')});
  assert.equal((await w.run(w.index.get(session), 'first')).output, 're:first');
});

test('an export that nobody reads closes its file', async () => {
  const path = file(chained(prompt('t1', 'one'), says('x'))), open = () => readdirSync('/proc/self/fd').filter(f => { try { return readlinkSync(`/proc/self/fd/${f}`) === path; } catch { return false; } }).length;
  const lines = await createTransfer({transcript: () => path, usage: () => null}).read({session: 'OLD'}, 'history');
  assert.equal(open(), 1);
  await lines.return();
  assert.equal(open(), 0);
});

test('a history has only what a person did not take back, and every tool of a message', async () => {
  const wrong = [prompt('t2', 'WRONG'), says('WRONG answer')], [c1, c2, r1, r2] = [call('c1', 'Bash', {n: 1}), call('c2', 'Bash', {n: 2}), result('c1', 'one'), result('c2', 'two')], rows = chained(prompt('t1', 'first'), says('ok'), wrong, prompt('t3', 'right'), c1, c2, r1, r2, says('done'));
  const by = id => rows.find(r => r.uuid === id);
  by('t3').parentUuid = by('t2').parentUuid;
  // Tools that ran together: the results hang on their own calls.
  by(c2.uuid).message.id = by(c1.uuid).message.id;
  by(r1.uuid).parentUuid = c1.uuid; by(r2.uuid).parentUuid = c2.uuid;
  assert.deepEqual((await all(historyOf(file(rows)))).filter(l => l.type !== 'turn').map(l => l.text ?? l.output), ['first', 'ok', 'right', 'one', 'two', 'done']);
});

test('a history has the output of a command that a person ran, and an export names files that stay behind', async () => {
  const path = file(chained(user('<bash-input>ls</bash-input>', {uuid: 't1'}), user('<bash-stdout>a.txt</bash-stdout><bash-stderr>warn</bash-stderr>'), prompt('t2', '@spec.md'), {type: 'attachment', uuid: 'f', attachment: {type: 'file', filename: '/x/spec.md', content: 'SPEC'}}, says('ok')));
  assert.deepEqual((await all(historyOf(path))).find(l => l.type === 'tool'), {type: 'tool', name: 'Bash', input: '{"command":"ls"}', output: 'a.txt\nwarn'});
  const {formats} = await createTransfer({transcript: () => path, usage: () => null}).describe({session: 'OLD'});
  assert.deepEqual(formats.map(f => f.loses), [['instructions', 'attachments'], ['instructions', 'attachments', 'reasoning']]);
});

test('an import is limited by what it writes, and its preview by its length', async t => {
  const w = await setup(t, {limits: {maxSessionSize: 200_000}}), what = {owner: null, lessor: 'ann', lease: 'L1', title: null, settings: {cwd: w.project, ...settings}, access, head: {format: 'history'}};
  await assert.rejects(w.sessions.import({...what, lines: from(Array(1000).fill({type: 'user', text: 'x'}))}), code('agent.session_too_large'));
  assert.deepEqual(readdirSync(join(w.home, 'sessions')), []);
  // The lease of a window opens the folder; what comes is held by no window.
  const free = await w.sessions.import({...what, lease: undefined, lent: 'L1', lines: from([{type: 'user', text: 'x'}])});
  assert.equal(w.index.get(free.session).lease, null);
  await assert.rejects(w.sessions.send(free, {input: 'x', access}), code('lease_required'));
  const {session} = await w.sessions.import({...what, lines: from([{type: 'user', text: 'long '.repeat(20_000)}])});
  assert.equal(w.index.get(session).preview.length, 200);
});
