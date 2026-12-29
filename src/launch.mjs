// `claude` in the sandbox of the lease of its session. It sees two folders more than the lease gives: its own, with the
// transcript of this session alone, and the one with the sign-in. Commands of the agent run in another sandbox, without
// both (tools.mjs); the tools that work inside of `claude` are kept from them by its rules.
import { createRequire } from 'node:module';
import { dirname } from 'node:path';

const PLACE = '/run/claude';
export const HOME = `${PLACE}/home`, LOGIN = `${PLACE}/login`, TOOLS = `${PLACE}/tools`;
const TOOL_MS = 3600_000;
const SOCKET = `${PLACE}/net/model.sock`, PORT = 3129;

/** The program that comes with the SDK, unchanged. */
export function claudeBinary() {
  const require = createRequire(createRequire(import.meta.url).resolve('@anthropic-ai/claude-agent-sdk'));
  for (const libc of ['-musl', '']) try { return require.resolve(`@anthropic-ai/claude-agent-sdk-linux-${process.arch}${libc}/claude`); } catch { /* the other one */ }
  throw new Error('Claude Code is not installed: npm must install the optional packages of @anthropic-ai/claude-agent-sdk');
}

// They act outside of the lease, ask people, or outlive the turn.
const REMOVED = ['AskUserQuestion', 'ListAgents', 'ReportFindings', 'EnterPlanMode', 'ExitPlanMode', 'EnterWorktree', 'ExitWorktree', 'RemoteTrigger', 'CronCreate', 'CronDelete', 'CronList', 'PushNotification', 'SendMessage', 'ScheduleWakeup', 'SavePlugin', 'Artifact', 'LSP', 'Monitor'];
const ALLOWED = ['Bash', 'BashOutput', 'KillShell', 'Read', 'Edit', 'Write', 'NotebookEdit', 'Glob', 'Grep', 'Skill', 'Agent', 'Task', 'TaskOutput', 'TaskStop', 'TaskCreate', 'TaskGet', 'TaskList', 'TaskUpdate', 'TodoWrite', 'ToolSearch'];
const WEB = ['WebSearch', 'WebFetch'];

/** network: of the lease. mcp: the names of the connections. */
export function settings({network, mcp = []}) {
  return {
    permissions: {
      defaultMode: 'dontAsk',
      allow: [...ALLOWED, ...(network ? WEB : []), ...mcp.map(name => `mcp__${name}`)],
      // /proc leads to the same files by other names.
      deny: [`Read(/${PLACE}/**)`, `Edit(/${PLACE}/**)`, 'Read(//proc/**)', 'Edit(//proc/**)', ...REMOVED, ...(network ? [] : WEB)],
    },
    disableAllHooks: true, disableSkillShellExecution: true, disableBundledSkills: true, skillOverrides: {'plugin-authoring': 'off'}, disableClaudeAiConnectors: true, syncClaudeAiSkills: false, syncClaudeAiPlugins: false,
    disableArtifact: true, autoMemoryEnabled: false,
  };
}

/** What the process is told; the rest of its environment is that of the lease. */
export const environment = {
  CLAUDE_CONFIG_DIR: HOME, CLAUDE_SECURESTORAGE_CONFIG_DIR: LOGIN,
  // `claude` runs git and other programs by itself, and the settings of a repository can make git run anything. Here it finds none.
  PATH: TOOLS, SHELL: `${TOOLS}/bash`, CLAUDE_CODE_SHELL: `${TOOLS}/bash`,
  // A command that outlives the turn would keep the turn open.
  CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1',
  // A tool may wait for a person who chooses a file.
  MCP_TOOL_TIMEOUT: String(TOOL_MS), CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT: String(TOOL_MS), CLAUDE_CODE_SDK_MCP_TOOL_IDLE_TIMEOUT: String(TOOL_MS),
  DISABLE_AUTOUPDATER: '1', DISABLE_TELEMETRY: '1', DISABLE_ERROR_REPORTING: '1',
};

/**
 * The command that starts `claude` with these arguments.
 * @param {{lease: string, session: string, cwd?: string, args: string[], home: string, login: string, tools: string, tunnel?: string, tty?: boolean, env?: object, binary?: string}} options
 *   home: the folder of the session; login: the folder with the sign-in; tools: the folder of writeTools; tunnel: the folder of the socket of openTunnel, for a lease without network
 */
export function launch({lease, session, cwd = '/tmp', args, home, login, tools, tunnel, tty = false, env = {}, binary = claudeBinary()}) {
  const lend = (from, to, mode) => ['--forward-holder', `${from}:${to}:${mode}`];
  const proxy = tunnel ? {HTTPS_PROXY: `http://127.0.0.1:${PORT}`, HTTP_PROXY: `http://127.0.0.1:${PORT}`} : {};
  const bridge = tunnel ? `: "$(${process.execPath} ${TOOLS}/bridge.mjs ${PORT} ${SOCKET} 3>&1 >/dev/null &)"; ` : '';
  return {command: 'pappai', args: ['--as', lease, '--tag', `session=${session}`, 'run', '--rpc', ...(tty ? ['--tty'] : []),
    ...lend(dirname(binary), `${PLACE}/bin`, 'ro'), ...lend(home, HOME, 'rw'), ...lend(login, LOGIN, 'rw'), ...lend(tools, TOOLS, 'ro'), ...(tunnel ? lend(tunnel, `${PLACE}/net`, 'ro') : []),
    ...Object.entries({...environment, ...proxy, ...env}).flatMap(([k, v]) => ['--env', `${k}=${v}`]),
    '/bin/sh', '-c', `${bridge}cd "$1" && shift && exec "$@"`, 'sh', cwd, `${PLACE}/bin/claude`, ...args]};
}

/** The same beside this APP, for a task without a lease. Such a process must have no tools of its own. */
export const launchAlone = ({args, home, login, cwd, env = {}, binary = claudeBinary()}) => ({command: binary, args, cwd,
  env: {...environment, HOME: cwd, PATH: cwd, SHELL: '/bin/sh', CLAUDE_CODE_SHELL: '/bin/sh', CLAUDE_CONFIG_DIR: home, CLAUDE_SECURESTORAGE_CONFIG_DIR: login, ...env}});
