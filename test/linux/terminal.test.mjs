// claude.terminal with the real program, on a real terminal, in the sandbox of a lease.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { ALL, terminal } from './claude-person.ts';
import { PKGS, SECRETS, signIn, sleep, test, until, world } from './claude-world.ts';

const PLAIN = {plain: true}, NET = {network: true};
const secret = w => { for (const s of SECRETS) assert.ok(!JSON.stringify(w.provider.requests).includes(s), 'the sign-in came to the model'); };
const file = (c, name) => until(name, () => existsSync(join(c.project, name)));

for (const kind of ['the main APP', 'a profile']) test(`with a lent lease the terminal of ${kind} makes sessions that open again only with one`, async t => {
  const w = await world(t, PLAIN), main = await w.main(), app = kind === 'a profile' ? (await w.profile('p', main)).id : main;
  const c = await w.caller('c', app, NET), began = Date.now(), x = terminal(t, c, app, {lend: ALL});
  await x.see('no sessions yet');
  const form = Date.now() - began;
  await x.start(c.project, {instructions: 'KEEP-TO-THIS'});
  await x.send('sh echo from-terminal > out.txt; pappai me > me.txt');
  await x.see('● got:');
  assert.equal(readFileSync(join(c.project, 'out.txt'), 'utf8'), 'from-terminal\n');
  assert.match(JSON.stringify(w.provider.requests[0].system), /KEEP-TO-THIS/);
  assert.deepEqual((await c.call('agent.session.list')).sessions, []);
  await x.send('/clear'); await sleep(800);
  await x.send('sh echo second > second.txt'); await file(c, 'second.txt'); await x.see('● got:');
  const list = await x.quit();
  assert.match(list, /echo from-terminal/); assert.match(list, /echo second/); assert.match(list, /no lease of its own/);
  const chosen = Date.now();
  await x.choose('from-terminal');
  await x.ready();
  await x.see('from-terminal');
  console.log(`# the form of ${kind}: ${form} ms, the program: ${Date.now() - chosen} ms`);
  assert.ok(!x.screen().includes('echo second'));
  await x.send('sh pwd > where.txt'); await file(c, 'where.txt'); await x.see('where.txt');
  assert.equal(readFileSync(join(c.project, 'where.txt'), 'utf8').trim(), c.project);
  await x.quit();
  x.type('\x03');
  await x.end();
  assert.equal(x.code, 0, x.screen());
  const none = terminal(t, c, app);
  await none.see('from-terminal');
  none.type('\r');
  await none.see('no lease of its own. To');
  secret(w);
});

for (const kind of ['the main APP', 'a profile']) test(`a session of ${kind} is either open in a window or at work through the methods`, async t => {
  const w = await world(t, PLAIN), main = await w.main(), app = kind === 'a profile' ? (await w.profile('p', main)).id : main;
  const c = await w.caller('c', app, NET), session = await c.create({title: 'Shared'});
  await c.run(session, 'the word is QUINCE');
  const x = terminal(t, c, app);
  await x.see('Shared'); await x.choose('Shared');
  await x.ready(); await x.see('QUINCE');
  assert.equal((await c.call('agent.session.get', {session})).window, true);
  for (const [method, input] of [['send', {input: 'x'}], ['run', {input: 'x'}], ['compact'], ['interrupt']]) assert.equal((await c.raw(`agent.session.${method}`, {session, ...input})).error?.code, 'agent.session_in_use', method);
  await x.send('typed by hand'); await x.see('● ok');
  assert.equal((await c.call('agent.session.handoff', {session})).output, 'ok');
  const known = c.events('agent.sessions.changed').length;
  await x.quit();
  await until('the news of the end', () => c.events('agent.sessions.changed').length > known);
  const got = await c.call('agent.session.get', {session});
  assert.deepEqual([got.window, got.turn.state], [undefined, 'ended']);
  assert.equal((await c.call('agent.session.turn.get', {session, turn: got.turn.id})).output, 'ok');
  assert.deepEqual((await c.call('agent.session.history', {session})).items.filter(i => i.role === 'user').map(i => i.text), ['the word is QUINCE', 'typed by hand']);
  assert.equal((await c.run(session, 'sh echo after')).status, 'completed');
  assert.match(JSON.stringify(w.provider.requests.at(-1).messages), /typed by hand/);
  // A window waits for the turn of somebody else, or ends it.
  await c.call('agent.session.send', {session, input: 'sh touch started; sleep 40'}); await file(c, 'started');
  await x.choose();
  await x.see('The agent is working in this session');
  x.type('\t'); await sleep(100); x.type('\t'); await sleep(100); x.type('\r');
  await x.ready(); await x.see('typed by hand');
  await until('the interruption', () => c.events('agent.session.turn').some(e => e.data.status === 'interrupted'));
  // The end of the lease ends the window and the session.
  await w.own(c.lease, '$.node.delete');
  await x.see(/Press Enter to return|Nothing is found/); if (x.screen().includes('Press Enter')) x.type('\r');
  await x.see('Nothing is found');
  await until('the deletion', () => c.events('agent.sessions.changed').some(e => e.data.change === 'deleted'));
  assert.deepEqual(readdirSync(join(w.dir, 'main', '.pappai-claude', main, 'sessions')), []);
});

test('what a person chooses in the window stays with the session', async t => {
  const w = await world(t, PLAIN), main = await w.main(), c = await w.caller('c', main, NET), session = await c.create();
  await c.run(session, 'one');
  const x = terminal(t, c, main);
  await x.see('one'); await x.choose('one'); await x.ready();
  await x.send('/rename Nice name'); await x.see('renamed to');
  await x.send('/model sonnet'); await x.see(/Switch model|Set model/); if (x.screen().includes('Switch model')) x.type('\r'); await x.see('Set model to');
  await x.send('/effort low'); await x.see('Set effort level to low');
  await x.send('/branch'); await x.see('Branched');
  await x.send('in the branch'); await x.see('● ok');
  await x.quit();
  // The search for "one" is still there.
  await x.see('one (Branch)');
  const {sessions} = await c.call('agent.session.list'), branch = sessions.find(s => s.session !== session);
  assert.equal(sessions.length, 2, JSON.stringify(sessions));
  const {title, settings} = await c.call('agent.session.get', {session});
  assert.deepEqual([title, settings.model, settings.effort], ['Nice name', 'sonnet', 'low'], JSON.stringify(settings));
  await c.run(session, 'two');
  assert.match(w.provider.requests.at(-1).model, /sonnet/);
  assert.ok(!JSON.stringify(w.provider.requests.at(-1).messages).includes('in the branch'));
  await c.run(branch.session, 'three');
  assert.match(JSON.stringify(w.provider.requests.at(-1).messages), /in the branch/);
});

test('a window goes on with the default model when the account does not have the chosen one', async t => {
  const asked = [], w = await world(t, {...PLAIN, answer: request => { asked.push(request.model); return request.model === 'claude-gone-1' ? {status: 404, type: 'not_found_error', message: 'model: claude-gone-1'} : {text: 'ok'}; }});
  const main = await w.main(), c = await w.caller('c', main, NET), session = await c.create({title: 'Lost', settings: {model: 'claude-gone-1'}});
  const x = terminal(t, c, main);
  await x.see('Lost'); await x.choose('Lost'); await x.ready();
  await x.send('hello'); await x.see('● ok');
  assert.ok(asked.includes('claude-gone-1') && asked.at(-1) !== 'claude-gone-1', JSON.stringify(asked));
  await x.quit();
  assert.equal((await c.call('agent.session.get', {session})).settings.model, 'claude-gone-1');
});

test('a window does not ask about trust in the folder of a repository', async t => {
  const w = await world(t, PLAIN), main = await w.main(), c = await w.caller('c', main, NET);
  mkdirSync(join(c.project, '.git')); mkdirSync(join(c.project, 'sub'));
  for (const cwd of [c.project, join(c.project, 'sub')]) {
    const x = terminal(t, c, main, {lend: ALL});
    await x.see('New session');
    await x.start(cwd);
    await x.send('sh echo asked-nothing'); await x.see('● got:');
    await x.quit(); x.type('\x03'); await x.end();
  }
});

test('a window does not show the sign-in, and nothing of the lender changes the program', async t => {
  const w = await world(t, PLAIN), main = await w.main();
  const vars = {LD_PRELOAD: '/nowhere.so', NODE_OPTIONS: '--no-warnings', BUN_OPTIONS: '--smol', NODE_EXTRA_CA_CERTS: '/x.pem', ALL_PROXY: 'http://127.0.0.1:1', ANTHROPIC_API_KEY: 'theirs', EDITOR: '/bin/cat', CLAUDE_CODE_SHELL_PREFIX: '/bin/cat', MINE: 'yes', TZ: 'UTC'};
  const c = await w.caller('c', main, {...NET, vars}), session = await c.create();
  assert.match((await c.run(session, 'sh echo "[$MINE]"')).output, /\[yes\]/);
  const names = () => readdirSync('/proc').flatMap(p => { try { return /^\d+$/.test(p) && readFileSync(`/proc/${p}/cmdline`, 'utf8').startsWith('/run/claude/bin/claude\0') ? [readFileSync(`/proc/${p}/environ`, 'utf8').split('\0').filter(Boolean)] : []; } catch { return []; } });
  const check = () => { const all = names(); assert.ok(all.length); for (const env of all) for (const name of Object.keys(vars)) if (name !== 'TZ') assert.ok(!env.some(e => e.startsWith(`${name}=`) && e !== 'LD_PRELOAD='), `${name}: ${env.join(' ')}`); };
  check();
  const x = terminal(t, c, main);
  await x.see('echo'); await x.choose('echo'); await x.ready();
  check();
  for (const text of ['look at @/run/claude/login/.credentials.json', 'read /run/claude/login/.credentials.json', 'sh cat /run/claude/login/.credentials.json']) { const n = w.provider.requests.length; await x.send(text); await until(text, () => w.provider.requests.length > n); await sleep(500); }
  x.type('!'); await sleep(200); await x.send('ls /run/claude/login; echo bang-$MINE'); await x.see('bang-yes');
  await x.send('/plugin marketplace add /tmp'); await x.see('is blocked by enterprise policy');
  await x.send('/login'); await x.see('Unknown command: /login');
  await x.send('/logout'); await x.see('Unknown command: /logout');
  secret(w);
  for (const s of SECRETS) assert.ok(!x.raw.includes(s));
  await x.quit();
});

test('the connections and the tools of pappai work in a window', async t => {
  const w = await world(t, PLAIN), main = await w.main();
  const mcp = await w.app({handlers: {use: {run: {command: process.execPath, args: [`${PKGS}/tests/fake-mcp.mjs`, 'Tracker']}, timeoutMs: null}},
    features: {'mcp.use': {type: 'method', handler: 'use', description: 'x', streams: {stdin: 'required', stdout: 'required'}, timeoutMs: null, schema: {input: {type: 'object', properties: {tools: {type: 'object'}}}}}}},
    {name: 'tracker', permissions: [], files: {open: [], keys: {code: {origin: '~', key: 'workspace', path: '/pkgs', access: 'R'}}}});
  const p = await w.profile('p', main, {permissions: [{node: mcp, methods: 'mcp.use'}], mcp: [{node: mcp}]}), c = await w.caller('c', p.id, NET), x = terminal(t, c, p.id, {lend: ALL});
  await x.start(c.project);
  await x.send('tool mcp__tracker__whoami {}'); await x.see(/got: .*Tracker \d/);
  await x.send('tool mcp__pappai__pappai_me {}'); await x.see(/got: .*(lease|name)/);
  assert.match(JSON.stringify(w.provider.requests.at(-1).messages), new RegExp(c.id));
});

test('without an account the form opens the sign-in of Claude itself', async t => {
  const w = await world(t, PLAIN), id = await w.claude('new', [{network: true}, {node: '.', events: ['agent.status.changed', 'account.**']}]), c = await w.caller('c', id, NET), x = terminal(t, c, id);
  await x.see('needs an account');
  await x.click('Sign in', {});
  await x.see(/claude\.(ai|com)\/|Paste code/);
  x.type('\x03');
  await x.see(/Press Enter to return|Not signed in/);
  if (x.screen().includes('Press Enter')) x.type('\r');
  await x.see('Not signed in');
  assert.equal((await w.own(id, 'agent.status')).account.mode, null);
});

test('a second account is added in the terminal and used from there', async t => {
  const w = await world(t, PLAIN), main = await w.main(), c = await w.caller('c', main, NET), x = terminal(t, c, main), home = join(w.dir, 'main', '.pappai-claude', main);
  await x.see('New session');
  await x.page('Account');
  await x.see('in use');
  await x.click('Add an account', {});
  await x.see(/claude\.(ai|com)\/|Paste code/);
  // The person signs in: the program leaves this file and ends.
  signIn(home, readdirSync(join(home, 'logins'))[0], 'SECRET-ACCESS-8');
  x.type('\x03');
  await x.see(/Press Enter to return|Signed in\./);
  if (x.screen().includes('Press Enter')) x.type('\r');
  await until('both', async () => (await w.own(main, 'claude.accounts.list')).accounts.length === 2);
  await x.see('Add an account');
  await x.click('│ Use │', {});
  await until('the other one', async () => (await w.own(main, 'claude.accounts.list')).accounts[1].selected);
  await x.see('This account is in use now');
});

for (const kind of ['the main APP', 'a profile']) test(`a session of another APP is imported in the terminal of ${kind} and goes on there`, async t => {
  const w = await world(t, PLAIN), a = await w.main(), b = await w.main('second'), app = kind === 'a profile' ? (await w.profile('p', b)).id : b;
  const from = await w.caller('from', a, NET), session = await from.create({title: 'Work'});
  await from.run(session, 'sh echo pelican');
  const c = await w.caller('c', app, {network: true, rights: [{node: a, methods: ['agent.status', 'claude.sessions.**'], discover: true}]}), x = terminal(t, c, app, {lend: ALL});
  await x.see('no sessions yet');
  await x.page('Import');
  await x.see('Choose an APP'); await x.click('Choose an APP'); await x.click('main');
  await x.click('Work');
  const told = await x.see('Stays behind');
  assert.match(told, /Everything goes over/); assert.match(told, /1 message|2 messages/); assert.ok(!told.includes('another provider'), told);
  // From the card over the level to the folder, and on to the button.
  x.type('\t\t'); await sleep(150); x.type('\x05\x15'); await sleep(100); x.type(c.project); await x.see(c.project);
  x.type('\t\t\t'); await sleep(150); x.type('\r');
  const list = await x.see('Imported');
  assert.match(list, /no lease of its own/);
  await x.choose();
  await x.ready(); await x.see('pelican');
  await x.send('sh pwd > where.txt'); await until('the file', () => existsSync(join(c.project, 'where.txt')));
  assert.equal(readFileSync(join(c.project, 'where.txt'), 'utf8').trim(), c.project);
  await until('the model', () => JSON.stringify(w.provider.requests.at(-1)).includes('where.txt') && JSON.stringify(w.provider.requests.at(-1)).includes('pelican'));
  await x.quit();
  assert.equal((await from.call('agent.session.get', {session})).title, 'Work');
  // Another window with another lease opens it: the import holds nothing.
  x.type('\x03'); await x.end();
  const y = terminal(t, c, app, {lend: ALL});
  await y.choose('Work'); await y.ready(); await y.see('pelican');
});

test('a session of which only the history came opens without a word about its model', async t => {
  const w = await world(t, PLAIN), a = await w.main(), b = await w.main('second');
  await w.own(b, 'agent.config.set', {config: {account: 'self'}});
  const from = await w.caller('from', a, NET), session = await from.create({title: 'Work'});
  await from.run(session, 'sh echo pelican');
  const c = await w.caller('c', b, {network: true, rights: [{node: a, methods: ['agent.status', 'claude.sessions.**'], discover: true}]}), x = terminal(t, c, b, {lend: ALL});
  await x.see('no sessions yet');
  await x.page('Import');
  await x.click('Choose an APP'); await x.click('main');
  await x.click('Work');
  await x.click('│ Everything'); await x.click('Only the history'); await x.see(/history goes over/);
  await x.click('Folder', {down: 2}); x.type('\x05\x15'); await sleep(100); x.type(c.project); await x.see(c.project);
  x.type('\t\t\t'); await sleep(150); x.type('\r');
  await x.see('Imported');
  await x.choose();
  await x.ready(); await x.see('pelican');
  await x.send('sh echo heron');
  await until('the model', () => { const sent = JSON.stringify(w.provider.requests.at(-1)); return sent.includes('heron') && sent.includes('pelican'); });
  assert.doesNotMatch(x.screen(), /could not be restored/);
});
