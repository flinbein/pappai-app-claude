// An APP that holds a lease and runs turns of the real program in it, for the tests of the sandbox.
import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { connect } from 'node:net';
import { query } from '/workspace/pkgs/node_modules/@anthropic-ai/claude-agent-sdk/sdk.mjs';
import { createRuntime } from '/workspace/pkgs/node_modules/@flinbein/pappai-agent-kit/src/runtime.mjs';
import { openServers } from '/workspace/pkgs/node_modules/@flinbein/pappai-agent-kit/src/mcp.mjs';
import { claudeBinary, launch, settings } from '/workspace/pkgs/node_modules/@flinbein/pappai-app-claude/src/launch.mjs';
import { sdkServers } from '/workspace/pkgs/node_modules/@flinbein/pappai-app-claude/src/mcp.mjs';
import { writeTools } from '/workspace/pkgs/node_modules/@flinbein/pappai-app-claude/src/tools.mjs';
import { openTunnel } from '/workspace/pkgs/node_modules/@flinbein/pappai-app-claude/src/tunnel.mjs';

async function turn({lease, session, resume = false, prompts, network, cwd, home, login, model, port, pappai = false, env = {}}) {
  mkdirSync(home, {recursive: true});
  copyFileSync('/workspace/pkgs/tests/cert.pem', `${home}/ca.pem`);
  const net = `/tmp/net-${session}`, tunnel = network ? null : (mkdirSync(net, {recursive: true}), await openTunnel({path: `${net}/model.sock`, hosts: [`model.test:${port}`], dial: () => connect(port, '127.0.0.1')}));
  let errors = '';
  const results = [], messages = [], link = openServers({lease, mcpLease: null, mcp: [], pappai});
  link.bind(session);
  await Promise.all(link.servers.map(s => s.upstream.probe(5000)));
  const {mcpServers} = sdkServers(link.servers);
  try {
    const options = {
      debugFile: '/run/claude/home/debug.log',
      ...(resume ? {resume: session} : {sessionId: session}), cwd: '/tmp', model: 'claude-haiku-5-5', settings: settings({network, mcp: Object.keys(mcpServers)}), mcpServers, settingSources: ['user'], strictMcpConfig: true, verbatimPrompts: true, permissionMode: 'dontAsk',
      pathToClaudeCodeExecutable: claudeBinary(), env: {},
      spawnClaudeCodeProcess: ({args, signal}) => {
        const {command, args: all} = launch({lease, session, cwd, args, home, login, tools: writeTools('/tmp/tools'), ...(tunnel ? {tunnel: net} : {}), env: {ANTHROPIC_BASE_URL: model, NODE_EXTRA_CA_CERTS: '/run/claude/home/ca.pem', ...env}});
        const child = spawn(command, all, {stdio: ['pipe', 'pipe', 'pipe'], signal});
        child.stderr.on('data', d => { errors = (errors + d).slice(-3000); });
        return child;
      },
    };
    const wait = [...prompts];
    let next = Promise.withResolvers();
    const q = query({prompt: (async function* () { for (const text of wait) { yield {type: 'user', parent_tool_use_id: null, message: {role: 'user', content: text}}; await next.promise; next = Promise.withResolvers(); } })(), options});
    for await (const m of q) {
      if (m.type === 'system' && m.subtype === 'init') messages.push({init: {tools: m.tools, skills: m.skills, plugins: m.plugins, mcp: m.mcp_servers, cwd: m.cwd, source: m.apiKeySource}});
      if (m.type === 'result') { results.push({subtype: m.subtype, text: m.result, errors: m.errors, denied: m.permission_denials}); next.resolve(); }
    }
    return {results, messages, errors};
  } catch (e) { return {results, messages, errors: `${e.message}\n${errors}`}; } finally { link.close(); await tunnel?.close(); }
}

const {AGENT_INPUT, AGENT_CALL} = process.env;
// The process of a window: the same through the lease that the caller lends to this call.
if (AGENT_CALL) {
  const input = JSON.parse(AGENT_INPUT), done = await turn({...input, lease: JSON.parse(AGENT_CALL).lent});
  writeFileSync(`${input.home}/result.json`, JSON.stringify(done));
} else createRuntime({onError: e => console.error(e), methods: {'probe.turn': turn}});
