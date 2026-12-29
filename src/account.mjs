// The sign-in with a Claude subscription. Only the program of Anthropic reads and writes it.
import { execFile } from 'node:child_process';
import { statSync } from 'node:fs';
import { join } from 'node:path';
import { query } from '@anthropic-ai/claude-agent-sdk';
import { MethodError } from '@flinbein/pappai-agent-kit/runtime';
import { claudeBinary, settings } from './launch.mjs';

const TIMEOUT_MS = 20_000;

export class Account {
  #folder; #env; #listeners = new Set(); #expired = 0; #known = null; #models = null;
  /** The sign-in happens in a window of the program, so nothing waits here. */
  signIn = null;

  /** folder: with the sign-in; env: for the program besides that */
  constructor({folder, env = {}}) {
    this.#folder = folder;
    this.#env = {PATH: process.env.PATH, HOME: process.env.HOME ?? '/tmp', ...env, CLAUDE_CONFIG_DIR: folder, DISABLE_AUTOUPDATER: '1', DISABLE_TELEMETRY: '1', DISABLE_ERROR_REPORTING: '1'};
  }
  onChange(listener) { this.#listeners.add(listener); return () => this.#listeners.delete(listener); }
  #changed(status, news = {}) { for (const l of this.#listeners) l(status, news); }
  /** When the file with the sign-in was written; 0 without one. */
  #written() { try { return statSync(join(this.#folder, '.credentials.json')).mtimeMs; } catch { return 0; } }

  #ask(...args) {
    return new Promise((resolve, reject) => execFile(claudeBinary(), args, {env: this.#env, cwd: '/tmp', timeout: TIMEOUT_MS}, (error, stdout, stderr) =>
      // `auth status` ends with 1 when nobody is signed in.
      error && typeof error.code !== 'number' ? reject(new MethodError('agent.provider_error', `Claude Code did not answer: ${error.code ?? error.signal}`)) : resolve({code: error?.code ?? 0, stdout, stderr})));
  }

  /** For runTerminal of the kit: the program where a person signs in on the terminal of a call. Its code comes to nobody else. */
  open() {
    return {command: '/usr/bin/env', args: ['-i', ...Object.entries({...this.#env, TERM: 'xterm-256color'}).map(([k, v]) => `${k}=${v}`), claudeBinary(), 'auth', 'login']};
  }

  /** A turn was refused because the sign-in is not valid any more. */
  expired() {
    if (this.#expired && this.#expired >= this.#written()) return;
    this.#expired = Date.now();
    this.#changed({state: 'expired'});
  }

  async status() {
    const written = this.#written();
    if (!written) return {state: 'login_required'};
    if (this.#known?.written !== written) {
      const {stdout} = await this.#ask('auth', 'status', '--json');
      let data;
      try { data = JSON.parse(stdout); } catch { throw new MethodError('agent.provider_error', 'Claude Code did not tell the state of the sign-in'); }
      this.#known = {written, status: data.loggedIn ? {state: 'ok', ...(data.email ? {label: data.email} : {}), ...(data.subscriptionType ? {plan: data.subscriptionType} : {})} : {state: 'login_required'}};
    }
    const {status} = this.#known;
    return status.state === 'ok' && this.#expired >= written ? {...status, state: 'expired'} : status;
  }

  async logout() {
    if ((await this.status()).state === 'login_required') throw new MethodError('not_logged_in', 'This APP is not signed in');
    const {code} = await this.#ask('auth', 'logout');
    if (code) throw new MethodError('agent.provider_error', 'Claude Code could not sign out');
    this.#expired = 0; this.#models = null;
    this.#changed(await this.status());
    return {};
  }

  /** The models of the account; the same until the next sign-in. */
  models() {
    const written = this.#written();
    if (this.#models?.written !== written) {
      const list = this.#listModels();
      this.#models = {written, list};
      list.catch(() => { if (this.#models?.list === list) this.#models = null; });
    }
    return this.#models.list;
  }
  async #listModels() {
    const end = Promise.withResolvers();
    const q = query({prompt: (async function* () { await end.promise; })(), options: {pathToClaudeCodeExecutable: claudeBinary(), env: this.#env, cwd: '/tmp', persistSession: false, settingSources: [], settings: settings({network: false}), strictMcpConfig: true}});
    let timer;
    try {
      const models = await Promise.race([q.supportedModels(), new Promise((_, reject) => { timer = setTimeout(() => reject(new MethodError('agent.provider_error', 'Claude Code did not tell its models')), TIMEOUT_MS); })]);
      return models.map(m => ({id: m.value, name: m.displayName, description: m.description, efforts: m.supportedEffortLevels ?? [], isDefault: m.value === 'default'}));
    } finally { clearTimeout(timer); end.resolve(); q.close(); }
  }
}
