// The history of a session as its users see it: messages and actions, no thoughts, no output of tools. A tool stands where it
// ended, so a cursor behind the last item misses nothing that comes later.
import { MethodError } from '@flinbein/pappai-agent-kit/runtime';
import { Transcript, meaning, toolItem } from './transcript.mjs';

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
/** A turn as far as its lines were read. */
class Turn {
  constructor(id, startedAt) { this.id = id; this.startedAt = this.endedAt = startedAt; this.end = null; }
  add({time, end}) { this.endedAt = time; if (end !== undefined) this.end = end; }
}

/**
 * @param {string | null} path
 * @param {{from?: string, direction?: 'forward' | 'backward', limit?: number}} page
 * @param {{turn: string, id: string, name: string, input: object, time: number}[]} running  tools that have not ended: they follow the last page
 * @returns {Promise<{items: object[], turns: Turn[], before: string | null, after: string}>}
 */
export const readHistory = (path, session, {from = 'end', direction = from === 'end' ? 'backward' : 'forward', limit = 50}, running = []) => reading(path, async file => {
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

/** One turn, or null when the file does not have it. */
export const readTurn = (path, id) => reading(path, async file => {
  for await (const {line, start} of file.containing(JSON.stringify(id))) {
    if (meaning(line)?.begins !== id) continue;
    let turn = null;
    for await (const next of file.forward(start)) {
      const entry = meaning(next.line);
      if (!entry) continue;
      if (turn && entry.begins !== undefined) break;
      turn ??= new Turn(id, entry.time);
      turn.add(entry);
    }
    return turn;
  }
  return null;
});
