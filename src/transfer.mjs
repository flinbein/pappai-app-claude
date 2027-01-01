// Sessions on their way to another APP. Claude Code keeps in the file of a session also its instructions, tools and folder,
// and would go on with them, so nothing but the conversation leaves it, and nothing else is taken in.
import { randomUUID } from 'node:crypto';
import { HISTORY, asHistory, closing } from '@flinbein/pappai-agent-kit/transfer';
import { Transcript, meaning } from './transcript.mjs';

export const FULL = 'claude/anthropic';
export const NO_RESULT = '[no result]';
const PICTURE = '[image]';
/** What the program adds to a summary: the path of the file that stays behind. */
const POINTER = /\n*If you need specific details from before compaction[^\n]*\.jsonl[^\n]*/g;

const isPrompt = l => l.type === 'attachment' && l.attachment?.type === 'queued_command' && l.attachment.commandMode === 'prompt';
const isBoundary = l => l.type === 'system' && l.subtype === 'compact_boundary';
const belongs = l => !!l && typeof l === 'object' && !l.isSidechain && ((l.type === 'user' || l.type === 'assistant') && l.message?.role === l.type || isPrompt(l) || isBoundary(l));
const parse = line => { try { return JSON.parse(line); } catch { return null; } };
const parts = content => typeof content === 'string' ? [{type: 'text', text: content}] : Array.isArray(content) ? content : [];
const plain = content => parts(content).map(c => c.type === 'text' ? c.text : `[${c.type}]`).join('\n');
const unlinked = content => typeof content === 'string' ? content.replace(POINTER, '') : parts(content).map(c => c.type === 'text' ? {...c, text: c.text.replace(POINTER, '')} : c);

/** What a person attached in a window. The program reads it for the model and stores it in forms that nobody documents. */
const isAttached = l => !l.isSidechain && l.type === 'attachment' && /file|directory|pdf|image|lines|resource/.test(l.attachment?.type ?? '');
const SHELL = /^<bash-input>(.*?)<\/bash-input>/s, PRINTED = /^<bash-std(?:out|err)>/;

async function* rowsOf(file, at = 0) { for await (const {line} of file.forward(at)) { const row = parse(line); if (row) yield row; } }

async function* full(file) {
  // Lines that stay behind leave those after them to the line before.
  const gone = new Map();
  for await (const row of rowsOf(file)) {
    const parentUuid = gone.has(row.parentUuid) ? gone.get(row.parentUuid) : row.parentUuid ?? null;
    if (!belongs(row)) { if (row.uuid) gone.set(row.uuid, parentUuid); continue; }
    const {sessionId: _, cwd: __, gitBranch: ___, slug: ____, ...line} = row;
    yield {line: {...line, parentUuid, ...(row.isCompactSummary ? {message: {...row.message, content: unlinked(row.message.content)}} : {})}};
  }
}

/** The boundary of the last compaction. */
async function lastBoundary(file) {
  for await (const {line, start} of file.containing('"subtype":"compact_boundary"')) { const row = parse(line); if (row && belongs(row) && isBoundary(row)) return {row, start}; }
  return null;
}

/**
 * Tells the lines that a person took back with a rewind. They stay in the file, but no line that still counts follows them:
 * the way goes from the last line to the one before it. Tools that ran together hang beside it.
 */
async function takenBack(file, at) {
  const rows = new Map(), on = new Set(), messages = new Set(), tools = new Set();
  let last = null;
  for await (const row of rowsOf(file, at)) {
    if (typeof row.uuid !== 'string' || rows.has(row.uuid)) continue;
    const parent = row.parentUuid ?? null;
    rows.set(row.uuid, {parent: parent === null || rows.has(parent) ? parent : last, message: row.type === 'assistant' ? row.message?.id : undefined, calls: parts(row.message?.content).filter(c => c?.type === 'tool_use').map(c => c.id)});
    if (!row.isSidechain) last = row.uuid;
  }
  for (let id = last; id !== null && !on.has(id); id = rows.get(id).parent) { on.add(id); const {message} = rows.get(id); if (message) messages.add(message); }
  for (const {message, calls} of rows.values()) if (messages.has(message)) for (const id of calls) tools.add(id);
  return row => typeof row.uuid === 'string' && !on.has(row.uuid) && !messages.has(row.message?.id) && !parts(row.message?.content).some(c => c?.type === 'tool_result' && tools.has(c.tool_use_id)) && !(isPrompt(row) && on.has(row.parentUuid));
}

async function* history(file) {
  const calls = new Map(), boundary = await lastBoundary(file), gone = await takenBack(file, boundary?.start);
  let shell = null;
  const answered = (id, more) => { const {name, input} = calls.get(id); calls.delete(id); return {type: 'tool', name, input, ...more}; };
  const left = () => [...calls.keys()].map(id => answered(id, {output: NO_RESULT}));
  function* linesOf(row) {
    if (row.isCompactSummary) { yield {type: 'summary', text: plain(unlinked(row.message.content))}; return; }
    const said = row.type === 'user' ? plain(row.message.content) : '';
    if (shell !== null && PRINTED.test(said)) { yield {type: 'tool', name: 'Bash', input: JSON.stringify({command: shell}), output: said.replace(/<\/bash-std(?:out|err)>\s*(?=<bash-std)/g, '\n').replace(/<\/?bash-std(?:out|err)>/g, '').trim()}; shell = null; return; }
    shell = SHELL.exec(said)?.[1] ?? null;
    // What it means for people is also what another agent has to know.
    const entry = meaning(Buffer.from(JSON.stringify(row)));
    if (!entry) return;
    if (entry.begins !== undefined) { yield* left(); yield {type: 'turn', time: entry.time}; }
    const content = parts(row.message?.content ?? row.attachment?.prompt), pictures = content.filter(c => c.type === 'image').map(() => PICTURE);
    for (const {kind, role, text} of entry.items) if (kind === 'message') { const said = [...(role === 'user' ? pictures : []), text].filter(Boolean).join('\n'); if (said) yield {type: role, text: said}; }
    for (const {id, name, input} of entry.calls ?? []) calls.set(id, {name: name.replace(/^mcp__(.+?)__(.+)$/, '$1.$2'), input: JSON.stringify(input ?? {})});
    for (const c of content) if (c.type === 'tool_result' && calls.has(c.tool_use_id)) yield answered(c.tool_use_id, {output: plain(c.content), ...(c.is_error ? {failed: true} : {})});
  }
  // Some messages from before a compaction may stay as they are; they follow its summary.
  const kept = new Set(boundary?.row.compactMetadata?.preservedMessages?.uuids ?? []);
  let summed = !kept.size;
  for await (const row of rowsOf(file, boundary?.start)) {
    if (!belongs(row) || isBoundary(row) || gone(row)) continue;
    yield* linesOf(row);
    if (!summed && row.isCompactSummary) { summed = true; for await (const old of rowsOf(file)) { if (old.uuid === boundary.row.uuid) break; if (kept.has(old.uuid) && belongs(old)) yield* linesOf(old); } }
  }
  yield* left();
}

/** The file as it is when this returns. */
async function reading(path, read) {
  const file = await Transcript.open(path);
  return closing(read(file), () => file.close());
}
export async function* fullOf(path) { yield* await reading(path, full); }
export async function* historyOf(path) { yield* await reading(path, history); }

/** Lines of a file from those of a package. */
export async function* fromFull(lines, {session, cwd}) {
  const seen = new Set();
  let last = null;
  for await (const {line} of lines) {
    if (!belongs(line) || typeof line.uuid !== 'string') continue;
    yield {...line, isSidechain: false, parentUuid: line.parentUuid === null || seen.has(line.parentUuid) ? line.parentUuid : last, sessionId: session, cwd};
    seen.add(last = line.uuid);
  }
}

const inputOf = text => { const input = parse(text); return input && typeof input === 'object' && !Array.isArray(input) ? input : {input: text}; };
export async function* fromHistory(lines, {session, cwd, version}) {
  let parentUuid = null, time = Date.now(), waiting = null;
  const row = (type, fields) => {
    const uuid = randomUUID(), made = {parentUuid, isSidechain: false, userType: 'external', cwd, sessionId: session, version, type, ...fields, uuid, timestamp: new Date(time++).toISOString()};
    parentUuid = uuid;
    return made;
  };
  const user = (content, fields) => row('user', {message: {role: 'user', content}, ...fields});
  const assistant = (block, stop_reason) => row('assistant', {message: {id: `msg_${randomUUID().replaceAll('-', '')}`, type: 'message', role: 'assistant', model: '<synthetic>', content: [block], stop_reason, stop_sequence: null, usage: {input_tokens: 0, output_tokens: 0}}});
  // Whether a text ends its turn shows only in what follows.
  function* said(ends) { if (waiting !== null) { const text = waiting; waiting = null; yield assistant({type: 'text', text}, ends ? 'end_turn' : 'tool_use'); } }
  for await (const given of lines) {
    const line = asHistory(given);
    yield* said(line.type !== 'tool' && line.type !== 'assistant');
    if (line.type === 'turn') time = Math.max(0, Math.min(line.time, 8e15));
    else if (line.type === 'assistant') waiting = line.text || null;
    else if (line.type === 'user') { if (line.text) yield user([{type: 'text', text: line.text}], {promptSource: 'sdk', rowSource: 'local'}); }
    else if (line.type === 'summary') {
      parentUuid = null;
      yield row('system', {subtype: 'compact_boundary', content: 'Conversation compacted', isMeta: false, compactMetadata: {trigger: 'auto', preTokens: 0}});
      yield user(line.text, {isCompactSummary: true, isVisibleInTranscriptOnly: true});
    } else {
      const id = `toolu_${randomUUID().replaceAll('-', '')}`;
      yield assistant({type: 'tool_use', id, name: line.name.replace(/[^\w-]/g, '_').slice(0, 128) || 'tool', input: inputOf(line.input)}, 'tool_use');
      yield user([{type: 'tool_result', tool_use_id: id, content: line.output, is_error: line.failed === true}]);
    }
  }
  yield* said(true);
}

/** What createAgent asks for exports. @param {{transcript(session: string): string | null, usage(row: object): {tokens?: number, window?: number} | null}} options */
export function createTransfer({transcript, usage}) {
  const ways = {[FULL]: full, [HISTORY]: history}, known = Object.keys(ways);
  return {
    formats: () => ({gives: known, takes: known}),
    async describe({session, ...row}) {
      const count = {turns: 0, messages: 0, actions: 0}, bytes = {[FULL]: 0, [HISTORY]: 0};
      let pictures = false, attached = false;
      for await (const line of await reading(transcript(session), history)) {
        bytes[HISTORY] += Buffer.byteLength(JSON.stringify(line)) + 1;
        if (line.type === 'turn') count.turns++; else if (line.type === 'tool') count.actions++; else count.messages++;
        pictures ||= line.type !== 'turn' && (line.text ?? line.output).includes(PICTURE);
      }
      for await (const line of await reading(transcript(session), full)) bytes[FULL] += Buffer.byteLength(JSON.stringify(line)) + 1;
      for await (const line of await reading(transcript(session), async function* (file) { for await (const row of rowsOf(file)) if (isAttached(row)) { yield row; return; } })) attached = !!line;
      const {turns, ...counts} = count, lost = ['instructions', ...(attached ? ['attachments'] : [])], {tokens, window} = usage({session, ...row}) ?? {};
      return {turns, ...(tokens ? {tokens} : {}), ...(window ? {window} : {}), formats: [{format: FULL, bytes: bytes[FULL], ...counts, loses: lost},
        {format: HISTORY, bytes: bytes[HISTORY], ...counts, loses: [...lost, 'reasoning', ...(pictures ? ['images'] : [])]}]};
    },
    read: ({session}, format) => reading(transcript(session), ways[format]),
  };
}
