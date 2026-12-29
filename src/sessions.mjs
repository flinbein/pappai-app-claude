// The sessions of the account at work. A turn has the ID of the message that began it. Each session has a folder of its
// own, and a process only while it works and a little longer.
import { randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream, mkdirSync, readdirSync, statSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { copyTranscriptForFork } from '@anthropic-ai/claude-agent-sdk';
import { sessionSettings } from '@flinbein/pappai-agent-kit/config';
import { HANDOFF, serviceInstructions } from '@flinbein/pappai-agent-kit/instructions';
import { openServers } from '@flinbein/pappai-agent-kit/mcp';
import { MethodError } from '@flinbein/pappai-agent-kit/runtime';
import { cutOf, wholeSize } from './history.mjs';
import { sdkServers } from './mcp.mjs';
import { ClaudeProcess } from './process.mjs';

const NO_PROJECT = {check: async () => [], prepare: async () => ''};
const READY_MS = 10_000, CHANGED_MS = 150, PREVIEW = 200;
export const RESTARTED = 'The application restarted during the turn';
const itemsOf = input => typeof input === 'string' ? [{type: 'text', text: input}] : input;
const previewOf = input => [...itemsOf(input).map(i => i.text ?? '').join(' ').trim().replace(/\s+/g, ' ')].slice(0, PREVIEW).join('') || 'Image';
/** A message of the API, from a text or the items {type: 'text', text} and {type: 'image', url} with a data URL. */
export function contentOf(input) {
  return itemsOf(input).map(item => {
    if (item.type === 'text') return {type: 'text', text: item.text};
    const [, media_type, data] = /^data:(image\/(?:png|jpeg|gif|webp));base64,(.+)$/s.exec(item.url ?? '') ?? [];
    if (!data) throw new MethodError('invalid_input', 'An image must be a data URL with PNG, JPEG, GIF or WebP', {path: '/input'});
    return {type: 'image', source: {type: 'base64', media_type, data}};
  });
}

function demand(mcp, strict) {
  const missing = mcp.filter(m => !m.ok);
  if (strict && missing.length) throw new MethodError('mcp_unavailable', `MCP connections are not available: ${missing.map(m => m.node).join(', ')}`, {mcp: missing.map(({node, error}) => ({node, ...error}))});
}

export class Sessions {
  #o; #live = new Map(); #queues = new Map(); #stopped = false;
  // The lease that a window lends to an unbound session, while the window is open.
  #lent = new Map();
  // Tasks beside the sessions, and folders that the index does not know yet.
  #tasks = new Set(); #making = new Set();

  /**
   * @param {object} options
   * @param {string} options.home  the folder of the APP; a session lives in sessions/ID
   * @param {() => {maxSessionSize: number, maxActiveTurns: number}} options.limits
   * @param {(of: {owner: string | null, lessor: string | null}, name: string, data: object) => void} options.publish
   * @param {(lease: string) => Promise<void>} options.readLease  throws lease_revoked or lease_suspended
   * @param {(lease: string) => Promise<boolean>} options.network  whether processes of the lease have the network
   * @param {(of: {lease: string | null, session: string, folder: string, cwd: string, network: boolean, args: string[]}) => {command: string, args: string[], cwd?: string, env?: object}} options.launch  lease: null for a task without one
   * @param {ReturnType<typeof import('./project.mjs').createProject>} [options.project]
   * @param {Function} [options.connect]  that of openServers
   */
  constructor(options) { this.#o = {project: NO_PROJECT, idleMs: 5 * 60_000, onExpired: () => {}, log: m => console.error(m), ...options}; }

  get loaded() { return this.#live.size; }
  /** Tools that have not ended: {turn, id, name, input, time}. */
  running(session) { return [...this.#live.get(session)?.running.values() ?? []]; }
  /** {tokens, window} after the last answer of the model, also inside a turn; null when there is no process. */
  usage(session) { return this.#live.get(session)?.usage ?? null; }

  folder(session) { return join(this.#o.home, 'sessions', session); }
  /** The file with the history; null before the first message. */
  transcript(session) {
    const projects = join(this.folder(session), 'projects');
    let folders = [];
    try { folders = readdirSync(projects); } catch { /* nothing was said yet */ }
    for (const name of folders) { const path = join(projects, name, `${session}.jsonl`); try { statSync(path); return path; } catch { /* another folder */ } }
    return null;
  }

  #queue(session, run) {
    const next = (this.#queues.get(session) ?? Promise.resolve()).then(run);
    const settled = next.catch(() => {}).then(() => { if (this.#queues.get(session) === settled) this.#queues.delete(session); });
    this.#queues.set(session, settled);
    return next;
  }
  #publish(live, name, data) { this.#o.publish(live, name, {session: live.session, ...data}); }
  #changed(live) { live.timer ??= setTimeout(() => this.#flush(live), CHANGED_MS); }
  #flush(live) {
    if (!live.timer) return;
    clearTimeout(live.timer);
    live.timer = null;
    this.#publish(live, 'session.changed', {});
  }

  // ---- What the process says

  #heard(live, m) {
    if (m.type === 'result') { this.#result(live, m); return; }
    if (m.type === 'system') { this.#compacted(live, m); return; }
    if (m.type !== 'assistant' && m.type !== 'user') return;
    // What a subagent does belongs to the tool that started it.
    if (m.parent_tool_use_id) return;
    const content = Array.isArray(m.message.content) ? m.message.content : [];
    if (m.type === 'assistant') {
      if (m.error === 'authentication_failed') live.expired = true;
      const {input_tokens: a = 0, cache_creation_input_tokens: b = 0, cache_read_input_tokens: c = 0, output_tokens: d = 0} = m.message.usage ?? {};
      if (a + b + c) live.usage = {tokens: (a ?? 0) + (b ?? 0) + (c ?? 0) + (d ?? 0), window: live.usage?.window ?? null};
      for (const {type, id, name, input} of content) if (type === 'tool_use') live.running.set(id, {turn: live.turn?.id, id, name, input, time: Date.now()});
    } else for (const {type, tool_use_id: id} of content) if (type === 'tool_result') live.running.delete(id);
    this.#changed(live);
  }

  #compacted(live, {subtype, uuid, compact_metadata: made, compact_result, compact_error}) {
    if (subtype === 'status' && compact_result === 'failed' && live.turn?.compacts) live.turn.failure = compact_error || 'The history was not compacted';
    if (subtype !== 'compact_boundary') return;
    if (live.usage && made.post_tokens !== undefined) live.usage = {...live.usage, tokens: made.post_tokens};
    // The program does not write our ID of this turn down.
    if (made.trigger !== 'manual' || !live.turn?.compacts) return;
    live.turn.made = true;
    this.#remember(live.session, {compactions: {...this.#o.index.get(live.session)?.state.compactions, [uuid]: live.turn.id}});
  }

  #result(live, m) {
    // Nobody waits for it: a process that begins or was interrupted between turns.
    if (!live.turn) return;
    const {turn} = live, failed = m.subtype !== 'success' || m.is_error;
    // A message that came too late for this turn begins the next one.
    // The program says so in words when there is nothing to compact.
    if (turn.compacts && !turn.made) turn.failure ??= m.result || 'The history was not compacted';
    const taken = m.user_message_uuids ?? (turn.compacts ? [] : null), late = taken && !turn.stop ? turn.messages.filter(id => !taken.includes(id) && !(turn.compacts && id === turn.id)) : [];
    this.#measure(live);
    if (live.expired) { live.expired = false; this.#o.onExpired(); }
    this.#finish(live, turn.stop ? {turn: turn.id, status: 'interrupted'}
      : failed || turn.failure ? {turn: turn.id, status: 'failed', error: turn.failure || m.errors?.join('; ') || m.result || m.subtype}
        : {turn: turn.id, status: 'completed', ...(m.result && !turn.compacts ? {output: m.result} : {})});
    if (late.length) this.#begin(live, late);
  }
  /** The program knows the window only while it runs; the count of the tokens comes with every answer. */
  #measure(live) {
    if (!live.usage || live.usage.window) return;
    live.process.window().then(window => {
      if (!window || this.#live.get(live.session) !== live) return;
      live.usage = {...live.usage, window};
      this.#keepUsage(live);
    }).catch(() => {});
  }
  #keepUsage(live) {
    const row = this.#o.index.get(live.session);
    if (row && live.usage) this.#o.index.update(live.session, {state: {...row.state, usage: live.usage}});
  }
  /** The process died. */
  #ended(live, reason) {
    if (this.#live.get(live.session) === live) this.#live.delete(live.session);
    clearTimeout(live.idle);
    live.link.close();
    if (!live.turn) return;
    if (live.turn.stop) this.#finish(live, {turn: live.turn.id, status: 'interrupted'});
    else { this.#o.log(`the process of session ${live.session} ended: ${reason}`); this.#cut(live, `Claude Code ended during the turn${reason ? `: ${reason}` : ''}`); }
  }

  // ---- Turns

  #begin(live, messages, compacts = false) {
    const [id] = messages;
    live.turn = {id, messages, compacts, stop: false, done: Promise.withResolvers()};
    clearTimeout(live.idle);
    this.#o.index.update(live.session, {turn: id, updatedAt: Date.now()});
    this.#publish(live, 'session.turn', {turn: id, state: 'working'});
  }
  #cut(live, error) {
    this.#o.index.cut(live.session);
    this.#finish(live, {turn: live.turn.id, status: 'failed', error});
  }
  #finish(live, result) {
    const {done} = live.turn;
    live.turn = null; live.last = result;
    live.running.clear();
    const row = this.#o.index.get(live.session);
    if (row) this.#o.index.update(live.session, {turn: null, updatedAt: Date.now(), state: {...row.state, lastTurn: result.turn, ...(live.usage ? {usage: live.usage} : {})}});
    this.#changed(live);
    this.#flush(live);
    const {turn, status, error} = result;
    this.#publish(live, 'session.turn', {turn, state: 'ended', status, ...(error !== undefined ? {error} : {})});
    this.#publish(live, 'session.turn.output', result);
    done.resolve(result);
    this.#rest(live);
  }
  /** At the start: turns that ran when the APP died. */
  recover() {
    for (const row of this.#o.index.working()) {
      const data = {session: row.session, turn: row.turn, status: 'failed', error: RESTARTED};
      this.#o.index.cut(row.session);
      this.#o.index.update(row.session, {state: {...row.state, lastTurn: row.turn}});
      this.#o.publish(row, 'session.turn', {...data, state: 'ended'});
      this.#o.publish(row, 'session.turn.output', data);
    }
  }
  /** The result of a turn that was sent here and has not been followed by another one. */
  async wait(session, turn) {
    const live = this.#live.get(session);
    if (live?.turn?.id === turn) return live.turn.done.promise;
    if (live?.last?.turn === turn) return live.last;
    throw new MethodError('agent.turn_not_found', 'The turn does not run');
  }

  // ---- Processes

  #rest(live) {
    clearTimeout(live.idle);
    live.idle = setTimeout(() => void this.#queue(live.session, () => { if (!live.turn && this.#live.get(live.session) === live) return this.#unload(live); }).catch(() => {}), this.#o.idleMs);
    live.idle.unref();
  }
  async #unload(live) {
    clearTimeout(live.idle);
    this.#flush(live);
    if (this.#live.get(live.session) === live) this.#live.delete(live.session);
    await live.process.close();
    live.link.close();
  }
  #open({session, lease, access, names}) {
    const link = openServers({lease, mcpLease: access.mcpLease, mcp: access.mcp, pappai: access.pappai, names, connect: this.#o.connect, log: this.#o.log});
    link.bind(session);
    return link;
  }
  /** The process of a session, started again when what it was started with has changed. */
  async #load(row, access) {
    if (JSON.stringify(row.state.access) !== JSON.stringify(access)) { row = {...row, state: {...row.state, access}}; this.#o.index.update(row.session, {state: row.state}); }
    const {session, owner, lessor, settings} = row, lease = this.#leaseOf(row), made = JSON.stringify([settings, access]);
    let live = this.#live.get(session);
    if (live && live.made === made) return live;
    if (live) await this.#unload(live);
    const folder = this.folder(session);
    mkdirSync(folder, {recursive: true, mode: 0o700});
    const link = this.#open({session, lease, access, names: row.state.names});
    try {
      const [network, project, mcp] = await Promise.all([this.#o.network(lease), this.#o.project.prepare({lease, settings, folder}), link.probe(), ...this.#warm(link)]);
      this.#running();
      this.#remember(session, {mcp, names: link.names});
      return this.#start({row, lease, made, folder, network, project, link, last: live?.last, usage: live?.usage});
    } catch (e) { link.close(); throw e; }
  }
  #remember(session, state) { const row = this.#o.index.get(session); if (row) this.#o.index.update(session, {state: {...row.state, ...state}}); }
  #start({row: {session, owner, lessor, settings, state: {access}}, lease, made, folder, network, project, link, last = null, usage}) {
    const {mcpServers, retry} = sdkServers(link.servers);
    const live = {session, owner, lessor, made, link, retry, turn: null, last, running: new Map(), timer: null, idle: null, expired: false, usage: usage ? {...usage, window: null} : null, process: null};
    live.process = this.#process({session, resume: this.transcript(session) !== null, settings, access, lease, folder, network, project, mcpServers,
      on: {message: m => this.#heard(live, m), ended: reason => this.#ended(live, reason)}});
    this.#live.set(session, live);
    return live;
  }
  #process({session, settings, access, lease, folder, network, project, cwd = settings.cwd ?? '/tmp', ...options}) {
    return new ClaudeProcess({session, model: settings.model, effort: settings.effort, network, onSpawn: this.#o.onSpawn,
      instructions: [lease ? serviceInstructions({pappai: access.pappai, mcp: access.mcp.length > 0}) : '', project, settings.instructions].filter(Boolean).join('\n\n'),
      launch: args => this.#o.launch({lease, session, folder, cwd, network, args}), ...options});
  }

  // ---- What the callers ask for

  #running() { if (this.#stopped) throw new MethodError('account_unavailable', 'This APP does not hold its account any more'); }
  #free() { if ([...this.#live.values()].filter(l => l.turn).length + this.#tasks.size >= this.#o.limits().maxActiveTurns) throw new MethodError('agent.busy', 'Too many turns run in this account'); }
  #row(session) {
    const row = this.#o.index.get(session);
    if (!row) throw new MethodError('agent.session_not_found', 'No such session');
    return row;
  }

  /** What a new session finds: its connections, and folders of skills that cannot be read. */
  async #check({session, lease, settings, access, strict = false, names}) {
    const link = this.#open({session, lease, access: {...access, pappai: false}, names});
    try {
      const [warnings, mcp] = await Promise.all([this.#o.project.check({lease, settings}), link.probe()]);
      demand(mcp, strict);
      return {warnings, mcp, names: link.names};
    } finally { link.close(); }
  }
  async #confirm(session, lease) {
    // The lease may have been closed before the index knew the session.
    try { await this.#o.readLease(lease); } catch (e) {
      if (e.code === 'lease_revoked') { this.#lent.delete(session); this.#o.index.remove(session); throw e; }
    }
  }

  /** lent: a session without a lease of its own, already open in the window that lends this one. */
  async create({owner = null, lessor = null, lease: own, lent, title = null, settings, access, strict = false}) {
    this.#running();
    const lease = own ?? lent, session = randomUUID();
    await this.#o.readLease(lease);
    const {warnings, mcp, names} = await this.#check({session, lease, settings, access, strict});
    this.#running();
    this.#o.index.add({session, owner, lessor: own ? lessor : null, lease: own ?? null, mcpLease: access.mcpLease, title, settings, state: {access, mcp, names}});
    if (!own) this.#lent.set(session, lent);
    await this.#confirm(session, lease);
    this.#o.publish(this.#row(session), 'sessions.changed', {session, change: 'created'});
    return {session, mcp, ...(warnings.length ? {warnings} : {})};
  }

  send({session}, message) { return this.#queue(session, () => this.#send(session, message)); }
  async #send(session, {input, turn, access, clientId}) {
    const row = this.#row(session), content = contentOf(input), id = clientId ?? randomUUID();
    await this.#o.readLease(this.#leaseOf(row));
    let live = this.#live.get(session);
    if (turn !== undefined && turn !== 'new' && live?.turn?.id !== turn) throw new MethodError('agent.turn_ended', 'The turn has ended');
    if (live?.turn) {
      if (turn === 'new') throw new MethodError('agent.busy', 'A turn is running', {turn: live.turn.id});
      // After an interruption the program would begin with this at once; it belongs to the next turn.
      if (live.turn.stop) await live.turn.done.promise;
      else { live.turn.messages.push(id); live.process.send(id, content); return {turn: live.turn.id, started: false}; }
    }
    const path = this.transcript(session);
    if (path && statSync(path).size >= this.#o.limits().maxSessionSize) throw new MethodError('agent.session_too_large', 'The session is too large. Start a new one from agent.session.handoff');
    this.#free();
    live = await this.#load(row, access);
    // Others may have begun while the process was made.
    this.#free();
    this.#begin(live, [id]);
    live.process.send(id, content);
    void live.retry();
    if (row.preview === null) this.#o.index.update(session, {preview: previewOf(input)});
    return {turn: id, started: true};
  }

  async run(row, {timeoutMs, signal, ...message}) {
    const {turn} = await this.send(row, message);
    const done = this.wait(row.session, turn);
    let timer;
    const limits = [done];
    if (timeoutMs) limits.push(new Promise(r => { timer = setTimeout(r, timeoutMs, {turn, status: 'working'}); }));
    if (signal) limits.push(new Promise(r => signal.addEventListener('abort', () => r({turn, status: 'working'}), {once: true})));
    try { return await Promise.race(limits); } finally { clearTimeout(timer); }
  }

  /** Asks the turn to end. Messages that wait in it are dropped with it. */
  async interrupt({session}) {
    const live = this.#live.get(session);
    if (!live?.turn || live.turn.stop) return;
    const {turn} = live;
    turn.stop = true;
    let left;
    try { left = await live.process.interrupt(); } catch { return; /* it has just ended, and that ends the turn */ }
    // The program would go on with them in a turn that nobody asked for.
    if (left.length && this.#live.get(session) === live) {
      this.#live.delete(session);
      await live.process.close();
      live.link.close();
      if (live.turn === turn) this.#finish(live, {turn: turn.id, status: 'interrupted'});
      clearTimeout(live.idle);
    }
  }

  /** Replaces the history that the model sees by a summary, in a turn of its own. */
  compact({session}, {access}) {
    return this.#queue(session, async () => {
      const row = this.#row(session), running = this.#live.get(session)?.turn;
      await this.#o.readLease(this.#leaseOf(row));
      if (running) throw new MethodError('agent.busy', 'A turn is running', {turn: running.id});
      this.#free();
      const live = await this.#load(row, access), id = randomUUID();
      this.#free();
      this.#begin(live, [id], true);
      live.process.command(id, '/compact');
      return {turn: id};
    });
  }

  // ---- Copies and tasks

  /** Writes a part of a session into the folder of another one. False: there was nothing to write. */
  async #copy(row, to, part = {}) {
    const path = this.transcript(row.session);
    let cut = {};
    if (part.upTo || part.before) {
      cut = path && await cutOf(path, part, row.state.compactions);
      if (!cut && part.upTo) throw new MethodError('agent.turn_not_found', 'No such turn in this session');
    }
    if (!path) return false;
    // The running turn is not in the file yet, or there is none: everything that is whole.
    const size = cut?.size ?? await wholeSize(path), folder = join(this.folder(to), 'projects', basename(dirname(path)));
    if (!size) return false;
    mkdirSync(folder, {recursive: true, mode: 0o700});
    await copyTranscriptForFork(createReadStream(path, {end: size - 1}), createWriteStream(join(folder, `${to}.jsonl`), {mode: 0o600}), {sessionId: to, ...(cut?.before ? {before: cut.before} : {})});
    return true;
  }
  /** Works with a folder that the index does not know. keep: whether it stays after success. */
  async #folderFor(session, run, keep = false) {
    this.#making.add(session);
    mkdirSync(this.folder(session), {recursive: true, mode: 0o700});
    let done = false;
    try { const result = await run(); done = true; return result; } finally { if (!done || !keep) await this.#clear(session); this.#making.delete(session); }
  }

  /** A copy with its lease, up to a turn or up to the running one. The turns keep their IDs. */
  async fork({session: source}, {turn, title, settings: given = {}, access}) {
    this.#running();
    const row = this.#row(source), lease = this.#leaseOf(row), session = randomUUID(), settings = sessionSettings(row.settings, given);
    await this.#o.readLease(lease);
    if (turn && turn === row.turn) throw new MethodError('agent.busy', 'This turn is running');
    return this.#folderFor(session, async () => {
      const [{warnings, mcp, names}, copied] = await Promise.all([this.#check({session, lease, settings, access, names: row.state.names}), this.#copy(row, session, turn ? {upTo: turn} : row.turn ? {before: row.turn} : {})]);
      this.#running();
      const lastTurn = copied ? turn ?? row.state.lastTurn : undefined, {compactions, usage} = row.state;
      this.#o.index.add({session, owner: row.owner, lessor: row.lessor, lease: row.lease, mcpLease: access.mcpLease, title: title ?? row.title, preview: copied ? row.preview : null, settings,
        state: {access, mcp, names, forkedFrom: source, ...(lastTurn ? {lastTurn} : {}), ...(compactions ? {compactions} : {}), ...(usage && !turn && copied ? {usage} : {})}});
      if (!row.lease) this.#lent.set(session, lease);
      await this.#confirm(session, lease);
      this.#o.publish(this.#row(session), 'sessions.changed', {session, change: 'created'});
      return {session, mcp, ...(warnings.length ? {warnings} : {})};
    }, true);
  }

  /** Runs a task beside the sessions: one turn in a folder that goes away with it. A task ends with its lease. */
  #aside(lease, signal, run) {
    this.#running();
    this.#free();
    const session = randomUUID(), task = {lease, failure: null, ended: Promise.withResolvers()};
    task.stop = failure => { task.failure ??= failure; task.ended.resolve({stopped: true}); };
    const stop = () => task.stop(new MethodError('agent.turn_failed', 'The turn was interrupted'));
    if (signal?.aborted) stop(); else signal?.addEventListener('abort', stop, {once: true});
    this.#tasks.add(task);
    return this.#folderFor(session, () => run(session, task)).finally(() => { this.#tasks.delete(task); signal?.removeEventListener('abort', stop); });
  }
  /** One turn; its text, or its data when options have a schema. */
  async #once(task, content, options) {
    const {promise, resolve} = task.ended;
    if (task.failure) throw task.failure;
    let expired = false;
    const process = this.#process({...options, on: {ended: reason => resolve({subtype: 'ended', is_error: true, result: `Claude Code ended during the turn${reason ? `: ${reason}` : ''}`}),
      message: m => { if (m.type === 'result') resolve(m); else if (m.error === 'authentication_failed') expired = true; }}});
    try {
      process.send(randomUUID(), content);
      const m = await promise;
      if (expired) this.#o.onExpired();
      if (task.failure) throw task.failure;
      if (m.terminal_reason === 'prompt_too_long') throw new MethodError('agent.input_too_large', 'The input does not fit into the context of the model');
      if (m.subtype === 'error_max_structured_output_retries') throw new MethodError('agent.turn_failed', 'The result does not follow the schema');
      if (m.subtype !== 'success' || m.is_error) throw new MethodError('agent.turn_failed', m.errors?.join('; ') || m.result || m.subtype);
      return options.schema ? m.structured_output : m.result ?? '';
    } finally { await process.close(); }
  }

  /** Without a lease there are no rights that tools could use, so the program has none; the MCP connections stay. */
  async execute({input, lease = null, settings, access: given, resultSchema: schema, strict = false, signal}) {
    const content = contentOf(input), access = lease ? given : {...given, pappai: false};
    return this.#aside(lease, signal, async (session, task) => {
      if (lease) await this.#o.readLease(lease);
      const folder = this.folder(session), link = this.#open({session, lease, access});
      try {
        const [network, project, mcp] = await Promise.all([lease ? this.#o.network(lease) : true, lease ? this.#o.project.prepare({lease, settings, folder}) : '', link.probe(), ...this.#warm(link)]);
        demand(mcp, strict);
        return {output: await this.#once(task, content, {session, resume: false, settings, access, lease, folder, network, project, mcpServers: sdkServers(link.servers).mcpServers, ...(schema ? {schema} : {}), ...(lease ? {} : this.#alone(folder))})};
      } finally { link.close(); }
    });
  }
  #warm(link) { return link.servers.filter(s => !s.node).map(s => s.upstream.probe(READY_MS)); }
  #alone(folder) {
    const cwd = join(folder, 'work');
    mkdirSync(cwd, {recursive: true, mode: 0o700});
    return {tools: [], cwd};
  }

  /** Asks a hidden copy for a summary: it does not disturb a running turn, and needs no lease. */
  async handoff({session: source}, {signal} = {}) {
    const row = this.#row(source), settings = {...row.settings, instructions: undefined};
    return this.#aside(null, signal, async (session, task) => {
      const resume = await this.#copy(row, session, row.turn ? {before: row.turn} : {}), folder = this.folder(session);
      return this.#once(task, contentOf(HANDOFF), {session, resume, settings, access: {mcp: [], pappai: false}, lease: null, folder, network: true, project: '', ...this.#alone(folder)});
    });
  }

  async rename({session}, title) {
    this.#o.index.update(session, {title});
    this.#o.publish(this.#row(session), 'sessions.changed', {session, change: 'updated'});
  }
  /** The next turn takes them from the index. */
  async set({session, settings: old}, settings) {
    this.#o.index.update(session, {settings: sessionSettings(old, settings)});
    this.#o.publish(this.#row(session), 'sessions.changed', {session, change: 'updated'});
  }

  /** Ends the turn and the process. */
  async #halt(live) {
    if (live.turn) {
      const {done} = live.turn;
      let timer;
      void this.interrupt(live);
      await Promise.race([done.promise, new Promise(r => { timer = setTimeout(r, 3000); })]);
      clearTimeout(timer);
      if (live.turn) this.#finish(live, {turn: live.turn.id, status: 'interrupted'});
    }
    await this.#unload(live);
  }
  delete({session}, still = () => true) {
    return this.#queue(session, async () => {
      const row = this.#o.index.get(session), live = this.#live.get(session);
      if (!row || !still()) return;
      if (live) await this.#halt(live);
      this.#lent.delete(session);
      this.#o.index.remove(session);
      this.#o.publish(row, 'sessions.changed', {session, change: 'deleted'});
      await this.#clear(session);
    });
  }
  async #clear(session) { await rm(this.folder(session), {recursive: true, force: true, maxRetries: 5, retryDelay: 100}).catch(e => this.#o.log(`the folder of a deleted session stays: ${e.code}`)); }
  /** At the start: folders of sessions that the index does not know. */
  async sweep() {
    let names = [];
    try { names = readdirSync(join(this.#o.home, 'sessions')); } catch { /* none yet */ }
    for (const name of names) if (!this.#making.has(name) && !this.#o.index.get(name)) await this.#clear(name);
  }

  // ---- Leases

  /** With what a session works: its own lease, or the one that the window with an unbound session lends. */
  #leaseOf({session, lease}) {
    const works = lease ?? this.#lent.get(session);
    if (!works) throw new MethodError('lease_required', 'This session has no lease of its own. It works only in a terminal that was opened with your permissions');
    return works;
  }
  async sweepUnbound(days) {
    for (const row of this.#o.index.unbound(Date.now() - days * 864e5)) await this.delete(row, () => !this.#lent.has(row.session));
  }
  #failTasks(lease, code, message) { for (const task of this.#tasks) if (task.lease === lease) task.stop(new MethodError(code, message)); }
  async leaseClosed(lease) { this.#failTasks(lease, 'lease_revoked', 'The lease of the task is closed'); await Promise.all(this.#o.index.byLease(lease).map(row => this.delete(row))); }
  async leaseSuspended(lease) { this.#failTasks(lease, 'lease_suspended', 'The lease of the task is suspended'); await Promise.all(this.#o.index.byLease(lease).map(row => this.interrupt(row))); }

  /** finish: the APP goes on without its account, so the turns end now. Otherwise the next start tells their end. */
  async stop({finish = false} = {}) {
    this.#stopped = true;
    const all = [...this.#live.values()];
    for (const task of this.#tasks) task.stop(new MethodError('account_unavailable', RESTARTED));
    if (finish) for (const live of all) if (live.turn) this.#cut(live, RESTARTED);
    for (const live of all) { clearTimeout(live.timer); clearTimeout(live.idle); }
    await Promise.all(all.map(async live => { await live.process.close(); live.link.close(); }));
  }
}
