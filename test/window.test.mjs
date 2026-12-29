// What a window leaves is taken over; the program itself is tested in a real pappai, in linux/terminal.test.mjs.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { learn } from '../src/history.mjs';
import { access, setup, sleep, test, until } from './helpers.mjs';

const open = (w, row, more = {}) => w.sessions.window(row, {access, ...more});
const folder = (w, s) => join(w.home, 'sessions', s);
/** Another session, as the program makes it in a window. */
function stray(w, from) {
  const id = randomUUID(), path = w.sessions.transcript(from), to = join(dirname(path), `${id}.jsonl`);
  writeFileSync(to, readFileSync(path, 'utf8').replaceAll(from, id));
  return {id, to};
}

test('while a window is open nothing else works in the session, and then it goes on', async t => {
  const w = await setup(t), s = await w.create();
  await w.run(s, 'one');
  const win = await open(w, s);
  assert.ok(w.sessions.open(s.session));
  for (const fn of [() => w.send(s, 'x'), () => w.run(s, 'x'), () => w.sessions.compact(s, {access}), () => w.sessions.interrupt(s), () => open(w, s)]) await assert.rejects(async () => fn(), {code: 'agent.session_in_use'});
  const [dir] = readdirSync(join(w.home, 'windows')), files = join(w.home, 'windows', dir);
  assert.deepEqual(readdirSync(files).sort(), ['instructions.md', 'mcp.json', 'settings.json']);
  await win.close(); await win.close();
  await until('the files are gone', () => !existsSync(files));
  assert.equal((await w.run(s, 'two')).output, 're:two');
});

test('a window does not open during a turn, and tells which', async t => {
  const w = await setup(t), s = await w.create(), {turn} = await w.send(s, 'wait');
  await until('the model', w.provider.waiting);
  await assert.rejects(open(w, s), {code: 'agent.busy', data: {turn}});
  assert.ok(!w.sessions.open(s.session));
});

test('sessions that began in a window get folders of their own, also after a crash', async t => {
  const w = await setup(t), s = await w.create();
  await w.run(s, 'one');
  const win = await open(w, s), a = stray(w, s.session);
  mkdirSync(a.to.replace('.jsonl', '')); writeFileSync(join(a.to.replace('.jsonl', ''), 'custom-title.json'), '{"customTitle":"Side"}');
  const silent = join(dirname(a.to), `${randomUUID()}.jsonl`);
  writeFileSync(silent, '{"type":"mode","mode":"normal"}\n');
  writeFileSync(join(folder(w, s.session), 'settings.json'), '{"model":"sonnet","modelSettings":{"x":{"effortLevel":"low"}}}');
  await win.close();
  const got = w.index.get(a.id);
  assert.deepEqual([got.title, got.preview, got.lease, got.lessor, got.settings.model, got.settings.effort, w.index.get(s.session).settings.model], ['Side', 'one', 'L1', 'ann', 'sonnet', 'low', 'sonnet']);
  assert.ok(!existsSync(silent) && !existsSync(a.to));
  assert.deepEqual(w.events.filter(e => e.change === 'created' && e.session === a.id).length, 1);
  w.index.update(a.id, {settings: {...got.settings, model: 'claude-haiku-5-5'}});
  assert.equal((await w.run(w.index.get(a.id), 'more')).output, 're:more');
  const b = stray(w, s.session);
  await w.sessions.sweep();
  assert.equal(w.index.get(b.id).preview, 'one');
});

test('a deletion ends the window, and a lent lease stays out of the session', async t => {
  const w = await setup(t), s = await w.create(), win = await open(w, s);
  await w.sessions.delete(s);
  await win.ended;
  assert.equal(w.index.get(s.session), null);
  assert.ok(!existsSync(folder(w, s.session)));
  const free = await w.create({lease: null}), lent = await open(w, free, {lent: 'L2', cwd: '/tmp'});
  assert.equal(w.index.get(free.session).settings.cwd, '/tmp');
  await lent.close();
  assert.equal(w.index.get(free.session).lease, null);
});

test('a program that stays keeps its session', async t => {
  const w = await setup(t), s = await w.create(), win = await open(w, s);
  const child = spawn('flock', ['-n', join(folder(w, s.session), '.window'), 'sleep', '1.5']);
  t.after(() => child.kill());
  await sleep(200);
  const from = Date.now();
  await win.close();
  assert.ok(Date.now() - from > 900, 'waited for the program');
});

test('what a turn left is learned from the file', async t => {
  const w = await setup(t), s = await w.create();
  const {turn} = await w.run(s, 'first');
  const last = await w.run(s, 'second'), found = await learn(w.sessions.transcript(s.session));
  assert.deepEqual([found.preview, found.turn, found.ended, typeof found.tokens], ['first', last.turn, true, 'number']);
  assert.notEqual(turn, last.turn);
  const cut = join(w.home, 'cut.jsonl'), text = readFileSync(w.sessions.transcript(s.session), 'utf8');
  writeFileSync(cut, text.slice(0, text.lastIndexOf('{', text.lastIndexOf('"type":"assistant"'))));
  assert.equal((await learn(cut)).ended, false);
  const empty = join(w.home, 'empty.jsonl'); writeFileSync(empty, '');
  assert.deepEqual(await learn(empty), {preview: null, turn: null, ended: null, tokens: null, time: null});
});
