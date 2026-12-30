// One process of `claude`: messages go in, and what it says comes out as calls of `on`.
import { spawn } from 'node:child_process';
import { query } from '@anthropic-ai/claude-agent-sdk';
import { claudeBinary, settings as rules } from './launch.mjs';

/** A message for the program. client_composed keeps its text from being taken for a command. */
const messageOf = (uuid, content, composed = true) => ({type: 'user', uuid, ...(composed ? {client_composed: true} : {}), parent_tool_use_id: null, message: {role: 'user', content}});

export class ClaudeProcess {
  #query; #waiting = []; #wake = null; #child = null; #errors = ''; #ended = Promise.withResolvers(); #closed = false;

  /**
   * @param {{session: string, resume: boolean, model?: string, effort?: string, instructions?: string, network: boolean, mcpServers?: object, tools?: string[], schema?: object, launch(args: string[]): {command: string, args: string[], cwd?: string, env?: object},
   *   on: {message(m: object): void, ended(reason: string): void}, onSpawn?(child: import('node:child_process').ChildProcess): void}} options
   *   tools: those of the program, all without it; schema: of the result; on.ended: the process is gone, although nobody closed it
   */
  constructor({session, resume, model, effort, instructions, network, mcpServers = {}, tools, schema, launch, on, onSpawn}) {
    this.#query = query({prompt: this.#input(), options: {
      ...(resume ? {resume: session} : {sessionId: session}), ...(model ? {model} : {}), ...(model && model !== 'default' ? {fallbackModel: 'default'} : {}), ...(effort ? {effort} : {}),
      systemPrompt: {type: 'preset', preset: 'claude_code', snapshot: false, ...(instructions ? {append: instructions} : {})},
      settings: rules({network, mcp: Object.keys(mcpServers)}), mcpServers, settingSources: ['user'], strictMcpConfig: true, permissionMode: 'dontAsk',
      ...(tools ? {tools} : {}), ...(schema ? {outputFormat: {type: 'json_schema', schema}} : {}),
      pathToClaudeCodeExecutable: claudeBinary(), env: {},
      spawnClaudeCodeProcess: ({args}) => {
        const {command, args: all, cwd, env} = launch(args);
        const child = this.#child = spawn(command, all, {stdio: ['pipe', 'pipe', 'pipe'], ...(cwd ? {cwd} : {}), ...(env ? {env} : {})});
        child.stderr.on('data', d => { this.#errors = (this.#errors + d).slice(-4096); });
        child.stdin.on('error', () => {});
        child.on('error', e => { this.#errors += e.message; this.#ended.resolve(); });
        child.on('close', () => this.#ended.resolve());
        onSpawn?.(child);
        return child;
      },
    }});
    void this.#read(on);
  }

  async #read(on) {
    let failure = '';
    try { for await (const m of this.#query) if (!this.#closed) on.message(m); } catch (e) { failure = e.message; }
    // A process that ended by itself after its input is as dead as one that failed.
    if (!this.#closed) { this.#closed = true; on.ended(this.#reason() ?? failure); this.#stop(); }
  }
  /** The error of pappai when it did not start the process, or the last line of the program. */
  #reason() {
    const last = this.#errors.trim().split('\n').at(-1);
    if (!last) return null;
    try { const {code, message} = JSON.parse(last); return `${code}: ${message}`; } catch { return last; }
  }
  async *#input() {
    while (!this.#closed) {
      while (this.#waiting.length) yield this.#waiting.shift();
      await new Promise(r => { this.#wake = r; });
    }
  }

  send(uuid, content) { this.#waiting.push(messageOf(uuid, content)); this.#wake?.(); }
  /** A command of the program itself, such as /compact. */
  command(uuid, text) { this.#waiting.push(messageOf(uuid, text, false)); this.#wake?.(); }
  /** Returns the messages that the program would still take up after this. */
  async interrupt() { return (await this.#query.interrupt())?.still_queued ?? []; }
  /** The size of the context window, as the program counts it. */
  async window() { return (await this.#query.getContextUsage({detail: 'summary'})).maxTokens; }

  #stop() {
    this.#wake?.();
    try { this.#query.close(); } catch { /* it has ended */ }
    // pappai ends what runs in the sandbox when its connection closes.
    this.#child?.kill('SIGTERM');
  }
  /** Ends the process; nothing is heard of it any more. Resolves when it is gone. */
  async close() {
    this.#closed = true;
    this.#stop();
    if (!this.#child) return;
    const timer = setTimeout(() => this.#child.kill('SIGKILL'), 3000);
    await this.#ended.promise;
    clearTimeout(timer);
  }
}
