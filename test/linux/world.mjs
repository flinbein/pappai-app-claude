// People with folders who lend them to an APP, in a real controller, with a stand-in for the model.
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import nodeTest from 'node:test';
import { listenAdminSocket, serveConnections } from '../src/admin-socket.ts';
import { appWorld } from './apps-helpers.ts';
// @ts-ignore: comes with the package
import { fakeProvider } from '/workspace/pkgs/tests/provider.mjs';

const [shard, shards] = (process.env.SHARD ?? '1/1').split('/').map(Number);
let count = 0;
export const test = (name, ...rest) => { if (count++ % shards === shard - 1) nodeTest(name, ...rest); };
export const PKGS = '/workspace/pkgs', SECRETS = ['SECRET-ACCESS-7', 'SECRET-REFRESH-7'];
const CREDENTIALS = () => JSON.stringify({claudeAiOauth: {accessToken: SECRETS[0], refreshToken: SECRETS[1], expiresAt: Date.now() + 8 * 3600_000, scopes: ['user:inference', 'user:profile'], subscriptionType: 'pro'}});
/** The first account of an APP, or another one, as a sign-in leaves it. */
export const signIn = (home, id, token = SECRETS[0]) => {
  const login = id ? join(home, 'logins', id) : join(home, 'claude');
  mkdirSync(login, {recursive: true});
  writeFileSync(join(login, '.credentials.json'), CREDENTIALS().replace(SECRETS[0], token), {mode: 0o600});
};
export const sleep = ms => new Promise(r => setTimeout(r, ms));
export async function until(what, fn, ms = 15_000) { for (const end = Date.now() + ms; Date.now() < end; await sleep(20)) { const v = await fn(); if (v) return v; } throw new Error(`timeout: ${what}`); }
const key = (path, access) => ({origin: '~', key: 'workspace', path, access});

/** plain: the model without TLS, for the whole APP, whose processes do not know the certificate. */
export async function world(t, {answer, plain = false} = {}) {
  const w = appWorld(), dir = mkdtempSync('/workspace/data/test-');
  chmodSync(dir, 0o755);
  // "sh COMMAND", "read PATH", "tool NAME JSON" make the model call a tool; then it answers with what the tool gave.
  const provider = await fakeProvider(t, answer ?? ((request, last) => {
    // The program adds messages of its own after what the person or the tool said.
    const blocks = request.messages.slice(request.messages.findLastIndex(m => m.role === 'assistant') + 1).flatMap(m => typeof m.content === 'string' ? [{type: 'text', text: m.content}] : m.content);
    const result = blocks.find(b => b.type === 'tool_result');
    if (result) return {text: `got: ${typeof result.content === 'string' ? result.content : JSON.stringify(result.content)}`};
    const text = blocks.filter(b => b.type === 'text').map(b => b.text).find(x => /^(sh|read|tool) /.test(x)) ?? '';
    if (text.startsWith('sh ')) return {call: {name: 'Bash', input: {command: text.slice(3), description: 'test', dangerouslyDisableSandbox: true}}};
    if (text.startsWith('read ')) return {call: {name: 'Read', input: {file_path: text.slice(5)}}};
    if (text.startsWith('tool ')) { const [, name, input] = text.match(/^tool (\S+) (.*)$/s); return {call: {name, input: JSON.parse(input)}}; }
    return {text: 'ok'};
  }), plain ? {} : {tls: {key: readFileSync(`${PKGS}/tests/key.pem`), cert: readFileSync(`${PKGS}/tests/cert.pem`)}});
  mkdirSync('/run/pappai-admin', {recursive: true});
  const server = await listenAdminSocket('/run/pappai-admin/rpc.sock', w.ctx), apps = [];
  t.after(async () => { for (const id of apps) { try { w.ctx.apps.stop(id); } catch { /* stopped */ } } w.stopAll(); server.close(); await sleep(300); });
  const must = r => { assert.ok(r && !r.error, JSON.stringify(r?.error ?? 'no answer')); return r.result; };

  const own = async (node, method, input = {}) => must(await w.owner.call(node, method, input));
  /** The APP of the package, set up and started. signedIn: with a sign-in of its own. */
  const claude = async (name, permissions, {signedIn = false} = {}) => {
    mkdirSync(join(dir, name));
    const id = w.ctx.tree.create('~', 'app', {name, permissions, files: {open: [], keys: {code: key('/pkgs', 'R'), home: key(`/data/${basename(dir)}/${name}`, 'RW')}},
      env: {vars: {HOME: [{$key: 'home'}], ANTHROPIC_BASE_URL: provider.url}}}).id;
    apps.push(id);
    if (signedIn) signIn(join(dir, name, '.pappai-claude', id));
    const setup = await new Promise(resolve => execFile('pappai', ['setup', id, '--', 'node', `${PKGS}/node_modules/@flinbein/pappai-app-claude/bin/setup.mjs`], (e, out, err) => resolve({code: e ? e.code : 0, err})));
    assert.equal(setup.code, 0, setup.err);
    await own(id, '$.lifecycle.start');
    return id;
  };
  /** The APP with an account of its own. */
  const main = async (name = 'main') => {
    const id = await claude(name, [{network: true}, {node: '.', events: ['agent.status.changed', 'account.**']}, {node: true, lease: true}], {signedIn: true});
    await own(id, 'agent.config.set', {config: {account: 'self', defaults: {model: 'claude-haiku-5-5'}}});
    return id;
  };
  /** An APP without a network and a sign-in that uses the account of mainId. */
  const profile = async (name, mainId, {permissions = [], ...config} = {}) => {
    const id = await claude(name, [{node: mainId, lease: true}, ...permissions]);
    const {id: lease} = await own(`${mainId}/+`, '$.new.lease', {name, to: [id], rpc: [{node: mainId, methods: 'account.**', events: ['agent.status.changed', 'account.**']}]});
    const {warnings} = await own(id, 'agent.config.set', {config: {account: {lease}, defaults: {model: 'claude-haiku-5-5'}, ...config}});
    return {id, lease, warnings};
  };
  const holder = async () => {
    const home = join(dir, 'holder');
    mkdirSync(join(home, 'login'), {recursive: true});
    writeFileSync(join(home, 'login', '.credentials.json'), CREDENTIALS(), {mode: 0o600});
    const id = await w.app({handlers: {main: {run: {command: process.execPath, args: ['--no-warnings', `${PKGS}/tests/holder.mjs`]}, persistent: true, concurrency: 16},
      window: {run: {command: process.execPath, args: ['--no-warnings', `${PKGS}/tests/holder.mjs`], env: {AGENT_INPUT: {$: 'input', json: true}, AGENT_CALL: {$: 'call', json: true}}}, timeoutMs: null}}, features: {'probe.turn': {type: 'method', handler: 'main', description: 'x', timeoutMs: null},
      'probe.window': {type: 'method', handler: 'window', description: 'x', timeoutMs: null, streams: {terminal: 'required'}, lease: 'optional'}}},
      {permissions: [{network: true}], files: {open: [], keys: {code: key('/pkgs', 'R'), home: key(`/data/${basename(dir)}/holder`, 'RW')}}});
    apps.push(id);
    /** Turns of one session. */
    const turns = async (who, prompts, {session = randomUUID(), ...more} = {}) => {
      const late = setTimeout(() => console.error('model saw', provider.seen, readFileSync(join(home, 'sessions', session, 'debug.log'), 'utf8').split('\n').slice(-60).join('\n')), 25_000);
      const r = must(await w.owner.req('call', {node: id, method: 'probe.turn', input: {lease: who.lease, session, prompts, network: who.network, cwd: who.project, home: join(home, 'sessions', session), login: join(home, 'login'), port: provider.port,
        model: who.network ? provider.url : `https://model.test:${provider.port}`, ...more}}, 40_000));
      clearTimeout(late);
      if (!r.results.length) console.error('model saw', provider.seen, r.errors);
      return {...r, session, texts: r.results.map(x => x.text ?? JSON.stringify(x))};
    };
    /** The input of the same turns for a call of probe.window by somebody without a network. */
    const input = (prompts, session = randomUUID()) => ({session, prompts, network: false, cwd: '/tmp', home: join(home, 'sessions', session), login: join(home, 'login'), port: provider.port, model: `https://model.test:${provider.port}`, pappai: true});
    return {id, home, turns, input};
  };
  const caller = async (name, app, {network = false, rights = [], vars = {}} = {}) => {
    const project = join(dir, name);
    mkdirSync(project);
    const id = w.ctx.tree.create('~', 'user', {name, account: name, permissions: [{node: app, methods: ['agent.**', 'claude.terminal'], events: 'agent.**', lease: true}, ...(network ? [{network: true}] : []), ...rights], files: {open: true, keys: {project: key(`/data/${basename(dir)}/${name}`, 'RW')}}, env: {vars}}).id;
    const c = w.open(id);
    const {id: lease} = must(await c.call(`${id}/+`, '$.new.lease', {name: 'session', to: [app], delegate: 1, exec: true, rpc: rights, files: true}));
    must(await c.req('subscriptions.add', {subscriptions: [{id: 's', node: app}]}));
    const raw = (method, input = {}) => c.call(app, method, input), call = async (method, input) => must(await raw(method, input));
    /** A call with the program, for the streams: {child, end: Promise<{code, out, err}>}. */
    const cli = async (method, input, ...streams) => {
      const path = join('/run/pappai-admin', `${id}.sock`), socket = createServer();
      serveConnections(socket, w.ctx, {nodeId: id, owner: false});
      await new Promise(r => socket.listen(path, r));
      const child = spawn('pappai', ['--socket', path, 'call', app, method, JSON.stringify(input), ...streams.map(s => `--${s}`)]), out = [], err = [];
      child.stdout.on('data', d => out.push(d)); child.stderr.on('data', d => err.push(d)); child.stdin.on('error', () => {});
      if (!streams.includes('stdin')) child.stdin.end();
      return {child, end: new Promise(r => child.on('close', code => { socket.close(); r({code, out: String(Buffer.concat(out)), err: String(Buffer.concat(err))}); }))};
    };
    return {id, project, lease, network, conn: c, cli, raw, call, events: name => c.out.filter(m => m.method === '$.event' && (!name || m.params.name === name)).map(m => m.params),
      create: async (input = {}) => (await call('agent.session.create', {lease, settings: {cwd: project}, ...input})).session, run: (session, input) => call('agent.session.run', {session, input})};
  };
  return {...w, dir, provider, must, own, claude, main, profile, holder, caller};
}
