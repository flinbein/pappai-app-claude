// A stand-in for the model: it records every request and answers as the test says.
import { createServer } from 'node:http';
import { createServer as createSecure } from 'node:https';

/** answer(request, last): {text} | {call: {name, input}} | {calls: […]} | {status, message}; last: the JSON of the last message. tls: {key, cert}. */
export async function fakeProvider(t, answer = () => ({text: 'ok'}), {tls} = {}) {
  const provider = {requests: [], seen: [], answer};
  const serve = async (req, res) => {
    const parts = [];
    for await (const p of req) parts.push(p);
    provider.seen.push(`${req.method} ${req.url}`);
    provider.auth = req.headers.authorization ?? req.headers['x-api-key'] ?? provider.auth;
    if (!req.url.startsWith('/v1/messages')) { res.writeHead(404, {'content-type': 'application/json'}).end('{}'); return; }
    const body = JSON.parse(Buffer.concat(parts).toString() || '{}');
    if (req.url.includes('count_tokens')) { res.writeHead(200, {'content-type': 'application/json'}).end('{"input_tokens":10}'); return; }
    // Titles and other small requests of the program come without tools, and so do a summary for another agent and a task without a lease.
    const main = (body.tools ?? []).length > 0 || /Write a summary (from which|that hands)|# without tools/.test(JSON.stringify(body.messages));
    if (main) provider.requests.push(body);
    const a = main ? await provider.answer(body, JSON.stringify(body.messages.at(-1))) : {text: 'title'};
    if (a.status) { res.writeHead(a.status, {'content-type': 'application/json'}).end(JSON.stringify({type: 'error', error: {type: a.type ?? 'invalid_request_error', message: a.message ?? 'refused'}})); return; }
    const n = provider.seen.length, calls = a.calls ?? (a.call ? [a.call] : []);
    const blocks = calls.length ? calls.map((c, i) => ({type: 'tool_use', id: `toolu_${n}_${i}`, name: c.name, input: c.input ?? {}})) : [{type: 'text', text: a.text}];
    const usage = {input_tokens: 10, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 5}, stop_reason = calls.length ? 'tool_use' : 'end_turn';
    const message = {id: `msg_${n}`, type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, stop_sequence: null, usage};
    if (!body.stream) { res.writeHead(200, {'content-type': 'application/json'}).end(JSON.stringify({...message, content: blocks, stop_reason})); return; }
    res.writeHead(200, {'content-type': 'text/event-stream'});
    const events = [{type: 'message_start', message}, ...blocks.flatMap((b, index) => [
      {type: 'content_block_start', index, content_block: b.type === 'text' ? {type: 'text', text: ''} : {...b, input: {}}},
      {type: 'content_block_delta', index, delta: b.type === 'text' ? {type: 'text_delta', text: b.text} : {type: 'input_json_delta', partial_json: JSON.stringify(b.input)}},
      {type: 'content_block_stop', index}]), {type: 'message_delta', delta: {stop_reason, stop_sequence: null}, usage}, {type: 'message_stop'}];
    res.end(events.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''));
  };
  const server = tls ? createSecure(tls, serve) : createServer(serve);
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(() => { server.closeAllConnections(); server.close(); });
  provider.port = server.address().port;
  provider.url = `http${tls ? 's' : ''}://127.0.0.1:${provider.port}`;
  return provider;
}
