// Sessions of the real Claude Code without pappai: the program runs next to the test, and the model is a stand-in.
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import nodeTest from 'node:test';
import { SessionIndex } from '@flinbein/pappai-agent-kit/sessions';
import { claudeBinary } from '../src/launch.mjs';
import { Sessions } from '../src/sessions.mjs';
import { fakeProvider } from './provider.mjs';

// Every container runs its share of the tests.
const [shard, shards] = (process.env.SHARD ?? '1/1').split('/').map(Number);
let count = 0;
export const test = (name, ...rest) => { if (count++ % shards === shard - 1) nodeTest(name, ...rest); };
export const sleep = ms => new Promise(r => setTimeout(r, ms));
export async function until(what, fn, ms = 15_000) { for (const end = Date.now() + ms; Date.now() < end; await sleep(10)) { const v = await fn(); if (v) return v; } throw new Error(`timeout: ${what}`); }
export const access = {mcpLease: null, mcp: [], pappai: false};

/** What a person said last, without what the program adds. */
export const said = request => request.messages.slice(request.messages.findLastIndex(m => m.role === 'assistant') + 1).filter(m => m.role === 'user').flatMap(m => typeof m.content === 'string' ? [{type: 'text', text: m.content}] : m.content);
/** "sh COMMAND" runs a command, "tool NAME JSON" uses a tool, "wait" does not answer until provider.go(), anything else is repeated. */
export function answers(provider) {
  const gate = {waiting: 0};
  provider.go = () => { gate.open?.resolve(); gate.open = null; };
  provider.waiting = () => !!gate.open;
  provider.answer = async request => {
    const blocks = said(request), result = blocks.find(b => b.type === 'tool_result');
    const texts = blocks.filter(b => b.type === 'text' && !b.text.startsWith('<system-reminder>')).map(b => b.text);
    if (result) return {text: `ran:${typeof result.content === 'string' ? result.content : result.content.map(c => c.text).join('')}`};
    const text = texts.join('|');
    if (text.startsWith('tool ')) { const [, name, input] = text.match(/^tool (\S+) (.*)$/s); return {call: {name, input: JSON.parse(input)}}; }
    if (text.startsWith('sh ')) return {call: {name: 'Bash', input: {command: text.slice(3), description: 'test'}}};
    if (texts.at(-1).startsWith('fail')) return {status: 400, message: 'the model refused'};
    if (text.startsWith('wait')) { gate.open ??= Promise.withResolvers(); await gate.open.promise; }
    return {text: `re:${text}`};
  };
}

export async function setup(t, {home = mkdtempSync(join(tmpdir(), 'claude-app-')), provider, limits = {}, signedIn = true, ...options} = {}) {
  if (!provider) { provider = await fakeProvider(t); answers(provider); }
  const login = join(home, 'claude');
  mkdirSync(login, {recursive: true});
  if (signedIn) writeFileSync(join(login, '.credentials.json'), JSON.stringify({claudeAiOauth: {accessToken: 'token-1', refreshToken: 'token-2', expiresAt: Date.now() + 8 * 3600_000, scopes: ['user:inference', 'user:profile'], subscriptionType: 'pro'}}), {mode: 0o600});
  // In a lease the shell cannot write into the folder of the session either, so the program works without its snapshot.
  const shell = join(home, 'bash');
  writeFileSync(shell, '#!/bin/sh\ncase "$*" in *SNAPSHOT_FILE*) exit 1;; esac\nexec /bin/sh "$@"\n', {mode: 0o755});
  const index = new SessionIndex(join(home, 'sessions.sqlite')), events = [], started = [], project = mkdtempSync(join(tmpdir(), 'project-')), leases = {};
  const sessions = new Sessions({home, windows: join(home, 'windows'), index, limits: () => ({maxSessionSize: 200 * 2 ** 20, maxActiveTurns: 4, unboundDays: 30, ...limits}),
    publish: (of, name, data) => events.push({name, ...data}), readLease: async lease => { if (leases[lease]) throw leases[lease]; }, network: async () => true, log: () => {},
    launch: ({args, cwd, session, folder, account}) => {
      started.push({session, args, account});
      return {command: claudeBinary(), args, cwd, env: {PATH: process.env.PATH, CLAUDE_CODE_SHELL: shell, SHELL: shell, HOME: '/tmp', CLAUDE_CONFIG_DIR: folder, CLAUDE_SECURESTORAGE_CONFIG_DIR: login, ANTHROPIC_BASE_URL: provider.url, DISABLE_AUTOUPDATER: '1', CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1', DISABLE_TELEMETRY: '1'}};
    }, ...options});
  t.after(() => sessions.stop());
  const create = async (input = {}) => index.get((await sessions.create({lessor: 'ann', lease: 'L1', settings: {cwd: project, model: 'claude-haiku-5-5'}, access, ...input})).session);
  const send = (row, input, more = {}) => sessions.send(row, {input, access, ...more});
  const run = (row, input, more = {}) => sessions.run(row, {input, access, ...more});
  return {home, provider, index, events, started, project, leases, sessions, create, send, run, turns: row => events.filter(e => e.name === 'session.turn' && e.session === row.session)};
}
