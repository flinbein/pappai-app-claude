// Lines as Claude Code 2.1.358 writes them, without the fields that nobody reads.
import { randomUUID } from 'node:crypto';

let clock = Date.parse('2026-12-29T04:00:00Z');
const stamp = () => new Date(clock += 1000).toISOString();
const row = (type, fields) => ({parentUuid: randomUUID(), isSidechain: false, type, uuid: randomUUID(), timestamp: stamp(), ...fields});
export const jsonl = rows => rows.flat(3).map(r => (typeof r === 'string' ? r : JSON.stringify(r)) + '\n').join('');
export const user = (content, fields = {}) => row('user', {promptSource: 'sdk', rowSource: 'local', message: {role: 'user', content: typeof content === 'string' ? [{type: 'text', text: content}] : content}, ...fields});
export const prompt = (uuid, text, fields) => user(text, {uuid, ...fields});
export const assistant = (block, stop_reason, fields = {}) => row('assistant', {message: {id: randomUUID(), role: 'assistant', content: [block], stop_reason, usage: {input_tokens: 1}}, ...fields});
export const says = (text, more = false) => assistant({type: 'text', text}, more ? 'tool_use' : 'end_turn');
export const thinks = text => assistant({type: 'thinking', thinking: text}, 'end_turn');
export const call = (id, name, input = {}) => assistant({type: 'tool_use', id, name, input}, 'tool_use');
export const result = (tool_use_id, content = 'OUTPUT', {is_error = false, ...fields} = {}) => user([{type: 'tool_result', tool_use_id, content, is_error}], {promptSource: undefined, ...fields});
export const absorbed = (source_uuid, text, commandMode = 'prompt') => row('attachment', {attachment: {type: 'queued_command', prompt: [{type: 'text', text}], source_uuid, commandMode}});
export const refused = text => assistant({type: 'text', text}, 'stop_sequence', {isApiErrorMessage: true, error: 'unknown'});
export const stopped = fields => user('[Request interrupted by user]', {rowSource: 'harness', promptSource: undefined, ...fields});
export const compacted = trigger => [row('system', {subtype: 'compact_boundary', content: 'Conversation compacted', compactMetadata: {trigger}}), user('SUMMARY', {isCompactSummary: true, isVisibleInTranscriptOnly: true, promptSource: undefined})];
/** What the program writes for itself between the messages. */
export const noise = (bytes = 0) => [{type: 'queue-operation', operation: 'enqueue'}, {type: 'api-request-blob', hash: 'h', message: {role: 'user', content: [{type: 'text', text: `"type":"user" ${'x'.repeat(bytes)}`}]}}, row('attachment', {attachment: {type: 'date', date: '2026-12-29'}}), {type: 'last-prompt', lastPrompt: 'x'}];
