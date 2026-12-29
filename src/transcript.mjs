// The file in which Claude Code keeps a session: one JSON in a line, and lines are only added. Most of it is for the program
// itself. Pages are read from the place where they are, so the size of the file does not matter.
import { open } from 'node:fs/promises';

// A search goes through the whole file, and there the number of the reads costs the most.
const CHUNK = 2 ** 18, SEARCH_CHUNK = 2 ** 20, NEWLINE = 10;
const KINDS = ['"type":"user"', '"type":"assistant"', '"type":"queued_command"', '"subtype":"compact_boundary"'].map(k => Buffer.from(k));
const CHANGES = {create: 'added'};
const FILE_TOOLS = {Write: 'file_path', Edit: 'file_path', NotebookEdit: 'notebook_path'};

export class Transcript {
  #file; size;
  /** path: null before the first message of a session */
  static async open(path) {
    const transcript = new Transcript();
    transcript.#file = path && await open(path, 'r');
    // The last line may be half written, by a program that works or by one that died.
    transcript.size = path ? await transcript.#lastNewline((await transcript.#file.stat()).size) : 0;
    return transcript;
  }
  async close() { await this.#file?.close(); }

  async #read(from, length, buffer = Buffer.allocUnsafe(length)) {
    let done = 0;
    while (done < length) {
      const {bytesRead} = await this.#file.read(buffer, done, length - done, from + done);
      if (!bytesRead) break;
      done += bytesRead;
    }
    return buffer.subarray(0, done);
  }
  /** The place behind the last newline before `end`. */
  async #lastNewline(end) {
    for (let at = end; at > 0; ) {
      const length = Math.min(CHUNK, at), found = (await this.#read(at - length, length)).lastIndexOf(NEWLINE);
      if (found !== -1) return at - length + found + 1;
      at -= length;
    }
    return 0;
  }
  /** Whether a line begins here. */
  async isPlace(at) { return Number.isInteger(at) && at >= 0 && at <= this.size && (at === 0 || (await this.#read(at - 1, 1))[0] === NEWLINE); }

  /** Lines with this text, the last first. It looks for bytes and does not take the file apart into lines. */
  async *containing(text) {
    const wanted = Buffer.from(text), buffer = Buffer.allocUnsafe(SEARCH_CHUNK + wanted.length);
    for (let position = this.size; position > 0; ) {
      const from = Math.max(0, position - SEARCH_CHUNK), chunk = await this.#read(from, Math.min(position + wanted.length - 1, this.size) - from, buffer), places = [];
      for (let found = -1; (found = chunk.indexOf(wanted, found + 1)) !== -1; ) places.push(from + found);
      let seen = Infinity;
      for (const place of places.reverse()) {
        if (place >= seen) continue;
        seen = await this.#lastNewline(place);
        yield (await this.forward(seen).next()).value;
      }
      position = Math.min(from, seen);
    }
  }
  /** Lines from a place on: {line, start, end}. */
  async *forward(at) {
    let parts = [], start = at;
    for (let position = at; position < this.size; ) {
      const chunk = await this.#read(position, Math.min(CHUNK, this.size - position));
      if (!chunk.length) return;
      let from = 0;
      for (let to; (to = chunk.indexOf(NEWLINE, from)) !== -1; from = to + 1) {
        const line = parts.length ? Buffer.concat([...parts, chunk.subarray(from, to)]) : chunk.subarray(from, to), end = position + to + 1;
        parts = [];
        yield {line, start, end};
        start = end;
      }
      if (from < chunk.length) parts.push(chunk.subarray(from));
      position += chunk.length;
    }
  }
  /** Lines before a place, the nearest first. */
  async *backward(at) {
    let parts = [], end = at;
    for (let position = at; position > 0; ) {
      const length = Math.min(CHUNK, position), chunk = await this.#read(position - length, length);
      // The newline before the place ends the first of them.
      let to = position === at ? length - 1 : length;
      for (let from; to > 0 && (from = chunk.lastIndexOf(NEWLINE, to - 1)) !== -1; to = from) {
        const line = parts.length ? Buffer.concat([chunk.subarray(from + 1, to), ...parts]) : chunk.subarray(from + 1, to), start = position - length + from + 1;
        parts = [];
        yield {line, start, end};
        end = start;
      }
      parts.unshift(chunk.subarray(0, to));
      position -= length;
    }
    if (end > 0) yield {line: Buffer.concat(parts), start: 0, end};
  }
}

const textOf = content => typeof content === 'string' ? content : content.filter(c => c.type === 'text').map(c => c.text).join('\n');
/** What a person typed in the terminal: null when it is no message to the model. */
function typed(text) {
  if (/^<(command-name|local-command-\w+|bash-stdout|bash-stderr)>/.test(text)) return null;
  const [, shell] = /^<bash-input>(.*?)<\/bash-input>/s.exec(text) ?? [];
  if (shell !== undefined) return `! ${shell.trim()}`;
  if (!text.startsWith('<command-message>')) return text;
  const part = tag => new RegExp(`<${tag}>(.*?)</${tag}>`, 's').exec(text)?.[1].trim() ?? '';
  return `${part('command-name')} ${part('command-args')}`.trim();
}
const toolName = name => name.replace(/^mcp__(.+?)__(.+)$/, '$1.$2');

/**
 * What a line means for the readers, or null. All parts are optional.
 * @returns {null | {time: number, begins?: string, items: object[], calls?: {id: string, name: string, input: object}[], end?: null | {status: string, error?: string, output?: string}}}
 *   begins: the ID of the turn that begins here; items: without their turn, and a tool, at the place of its result, without its name;
 *   end: how the turn ended if nothing follows, null when it goes on
 */
export function meaning(line) {
  if (!KINDS.some(k => line.includes(k))) return null;
  let row;
  try { row = JSON.parse(line); } catch { return null; }
  const {type, uuid} = row, time = Date.parse(row.timestamp);
  // What a subagent does belongs to the tool that started it.
  if (row.isSidechain) return null;
  const message = (role, id, text, more) => ({id, time, status: 'completed', kind: 'message', role, text, ...more});
  if (type === 'system' && row.subtype === 'compact_boundary') {
    // One that was asked for is a turn of its own; the program makes the others inside a turn.
    return {time, ...(row.compactMetadata?.trigger === 'manual' ? {begins: uuid, end: {status: 'completed'}} : {}), items: [{id: uuid, time, status: 'completed', kind: 'action', name: 'compact'}]};
  }
  if (type === 'attachment') {
    const {type: kind, commandMode, prompt, source_uuid} = row.attachment ?? {};
    return kind === 'queued_command' && commandMode === 'prompt' ? {time, items: [message('user', source_uuid ?? uuid, textOf(prompt))]} : null;
  }
  const content = row.message?.content;
  if (type === 'assistant' && Array.isArray(content)) {
    const {stop_reason: stop} = row.message, ends = stop && stop !== 'tool_use', text = textOf(content);
    const calls = content.filter(c => c.type === 'tool_use');
    if (row.isApiErrorMessage) return {time, items: [], end: {status: 'failed', error: text}};
    return {time, calls, items: text ? [message('assistant', uuid, text, ends ? {final: true} : {})] : [], end: ends ? {status: 'completed', ...(text ? {output: text} : {})} : null};
  }
  if (type !== 'user' || content === undefined || row.isCompactSummary) return null;
  if (row.rowSource === 'harness' && textOf(content).startsWith('[Request interrupted by user')) return {time, items: [], end: {status: 'interrupted'}};
  const results = Array.isArray(content) ? content.filter(c => c.type === 'tool_result') : [];
  if (results.length) return {time, end: null, items: results.map(r => ({id: r.tool_use_id, time, status: r.is_error ? 'failed' : 'completed', kind: 'tool', change: CHANGES[row.toolUseResult?.type] ?? 'modified'}))};
  // The program continues by itself, after a limit for example: a turn without a message of a person.
  const own = row.promptSource === 'system';
  if (row.rowSource === 'harness' || row.turnCompanion || (row.isMeta && !own)) return null;
  // Messages that came together are one line with the ID of the last.
  const merged = row.mergedSendUuids?.length ? row.mergedSendUuids : null, begins = merged?.[0] ?? uuid;
  const text = typed(merged && Array.isArray(content) ? content.filter(c => c.type === 'text').map(c => c.text.replace(/\n$/, '')).join('\n') : textOf(content));
  return text === null ? null : {time, begins, items: own ? [] : [message('user', begins, text)], end: null};
}

/** A finished or running tool for the readers. */
export function toolItem({change, ...item}, {name, input}) {
  const path = FILE_TOOLS[name] && input?.[FILE_TOOLS[name]];
  return {...item, name: toolName(name), ...(path ? {files: [{path, change}]} : {})};
}
