// The history of a session as its users see it: messages and actions, no thoughts, no output of tools. A tool stands where it
// ended, so a cursor behind the last item misses nothing that comes later.
import { MethodError } from '@flinbein/pappai-agent-kit/runtime';
import { Transcript, meaning as meaningOf, toolItem } from './transcript.mjs';

// An answer of the APP must fit into one line of the protocol, 16 MiB, whatever its escaping does to the size.
const PAGE_BYTES = 2 ** 21;

function shorten(item, bytes) {
  if (item.text === undefined || Buffer.byteLength(item.text) <= bytes) return item;
  return {...item, text: new TextDecoder().decode(Buffer.from(item.text).subarray(0, bytes), {stream: true}), truncated: true};
}

// A cursor is a place between two lines of the file.
const encode = (session, at) => Buffer.from(JSON.stringify([session, at])).toString('base64url');
async function decode(session, text, file) {
  let cursor;
  try { cursor = JSON.parse(Buffer.from(text, 'base64url').toString()); } catch { /* refused below */ }
  if (!Array.isArray(cursor) || cursor[0] !== session || !await file.isPlace(cursor[1])) throw new MethodError('agent.invalid_cursor', 'The cursor is not from the history of this session');
  return cursor[1];
}

async function reading(path, read) {
  const file = await Transcript.open(path);
  try { return await read(file); } finally { await file.close(); }
}
/** names: turns that the program did not give our ID, {its ID: ours}. */
const reader = names => line => {
  const entry = meaningOf(line);
  return entry && names[entry.begins] ? {...entry, begins: names[entry.begins]} : entry;
};
/** A turn as far as its lines were read. */
class Turn {
  constructor(id, startedAt) { this.id = id; this.startedAt = this.endedAt = startedAt; this.end = null; }
  add({time, end}) { this.endedAt = time; if (end !== undefined) this.end = end; }
}

/**
 * @param {string | null} path
 * @param {{from?: string, direction?: 'forward' | 'backward', limit?: number}} page
 * @param {{turn: string, id: string, name: string, input: object, time: number}[]} running  tools that have not ended: they follow the last page
 * @param {Record<string, string>} names  as in state.compactions
 * @returns {Promise<{items: object[], turns: Turn[], before: string | null, after: string}>}
 */
export const readHistory = (path, session, {from = 'end', direction = from === 'end' ? 'backward' : 'forward', limit = 50}, running = [], names = {}) => reading(path, async file => {
  const meaning = reader(names);
  const at = from === 'start' ? 0 : from === 'end' ? file.size : await decode(session, from, file);
  const forward = direction === 'forward', page = [], calls = new Map();
  const learn = entry => { for (const c of entry.calls ?? []) calls.set(c.id, c); };
  let count = 0, first = at, last = at, more = false, begin = null, rest = null;

  if (forward) {
    last = file.size;
    rest = file.forward(at);
    for (let step; !(step = await rest.next()).done; ) {
      const {line, end} = step.value;
      const entry = meaning(line);
      if (!entry) continue;
      page.push(entry);
      if ((count += entry.items.length) >= limit) { last = end; break; }
    }
  }
  // Backward the page itself, and in both directions what its first items need: the beginning of their turn and the calls of the tools.
  const needs = () => !page.length || page[0].begins === undefined;
  if (!forward || (at > 0 && page.length && needs())) {
    for await (const {line, start} of file.backward(at)) {
      const entry = meaning(line);
      if (!entry) continue;
      if (!forward && count < limit) { page.unshift(entry); count += entry.items.length; first = start; continue; }
      learn(entry);
      more ||= entry.items.length > 0;
      if (entry.begins !== undefined) begin ??= entry;
      if ((begin || !needs()) && (more || forward)) break;
    }
  }

  const turns = new Map(), items = [];
  let turn = null;
  const enter = (id, time) => { turn = new Turn(id, time); turns.set(id, turn); };
  if (page.length && needs()) enter(begin?.begins ?? session, begin?.time ?? page[0].time);
  for (const entry of page) {
    learn(entry);
    if (entry.begins !== undefined) enter(entry.begins, entry.time);
    turn.add(entry);
    for (const item of entry.items) items.push({...(item.kind === 'tool' ? toolItem(item, calls.get(item.id) ?? {name: 'tool'}) : item), turn: turn.id});
  }
  // How the last turn ended may stand behind the page.
  if (turn && last < file.size) for await (const {line} of rest ?? file.forward(last)) {
    const entry = meaning(line);
    if (entry?.begins !== undefined) break;
    if (entry) turn.add(entry);
  }
  // The program tells of the end of a tool a little later than it writes it down.
  const known = new Set(items.map(i => i.id));
  if (last === file.size && (forward || from === 'end')) for (const {turn: id, time, ...call} of running) {
    if (known.has(call.id)) continue;
    items.push({...toolItem({id: call.id, time, status: 'inProgress', kind: 'tool', change: 'modified'}, call), turn: id});
    if (!turns.has(id)) enter(id, time);
  }
  const shown = new Set(items.map(i => i.turn)), bytes = Math.floor(PAGE_BYTES / limit);
  return {items: items.map(i => shorten(i, bytes)), turns: [...turns.values()].filter(x => shown.has(x.id)),
    before: forward ? (from === 'start' || at === 0 ? null : encode(session, at)) : more ? encode(session, first) : null, after: encode(session, last)};
});

/** The line that begins a turn, or undefined. */
async function beginning(file, id, names) {
  const meaning = reader(names), own = Object.keys(names).find(k => names[k] === id) ?? id;
  for await (const found of file.containing(JSON.stringify(own))) if (meaning(found.line)?.begins === id) return found;
}
/** One turn, or null when the file does not have it. */
export const readTurn = (path, id, names = {}) => reading(path, async file => {
  const meaning = reader(names), found = await beginning(file, id, names);
  if (!found) return null;
  let turn = null;
  for await (const next of file.forward(found.start)) {
    const entry = meaning(next.line);
    if (!entry) continue;
    if (turn && entry.begins !== undefined) break;
    turn ??= new Turn(id, entry.time);
    turn.add(entry);
  }
  return turn;
});

/** The tokens in the context after an answer of the model; 0 when it does not tell. */
export function tokensOf({input_tokens: a, cache_creation_input_tokens: b, cache_read_input_tokens: c, output_tokens: d} = {}) {
  const input = (a ?? 0) + (b ?? 0) + (c ?? 0);
  return input && input + (d ?? 0);
}
/**
 * What the index learns from a file that a window wrote: the first message, and the last turn.
 * @returns {Promise<{preview: string | null, turn: string | null, ended: boolean | null, tokens: number | null, time: number | null}>}  ended: null when nothing was said
 */
export const learn = (path, names = {}) => reading(path, async file => {
  const meaning = reader(names), found = {preview: null, turn: null, ended: null, tokens: null, time: null};
  for await (const {line} of file.backward(file.size)) {
    const entry = meaning(line);
    if (!entry) continue;
    found.time ??= entry.time;
    if (found.tokens === null && entry.calls) found.tokens = tokensOf(JSON.parse(line).message.usage) || null;
    if (entry.end !== undefined) found.ended ??= entry.end !== null;
    if (entry.begins !== undefined) { found.turn = entry.begins; break; }
  }
  if (found.turn) for await (const {line} of file.forward(0)) {
    const item = meaning(line)?.items.find(i => i.role === 'user');
    if (item) { found.preview = item.text; break; }
  }
  return found;
});

/** The size without a line that is half written. */
export const wholeSize = path => reading(path, async file => file.size);
/**
 * For a copy up to a turn, or before one: the first line that it leaves out.
 * @param {{upTo?: string, before?: string}} part
 * @returns {Promise<{size: number, before?: string} | null>} size: of the whole lines; null when there is no such turn
 */
export const cutOf = (path, {upTo, before}, names = {}) => reading(path, async file => {
  const cut = ({line}) => ({size: file.size, before: JSON.parse(line).uuid}), found = await beginning(file, upTo ?? before, names);
  if (!found) return null;
  if (before) return cut(found);
  for await (const next of file.forward(found.end)) if (meaningOf(next.line)?.begins !== undefined) return cut(next);
  return {size: file.size};
});
