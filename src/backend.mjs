// The account that this APP holds: the sign-in and the sessions.
import { execFile } from 'node:child_process';
import { mkdirSync, readlinkSync } from 'node:fs';
import { join } from 'node:path';
import { Accounts, Gate } from '@flinbein/pappai-agent-kit/accounts';
import { MethodError } from '@flinbein/pappai-agent-kit/runtime';
import { SessionIndex, learnLessors, sweepLeases } from '@flinbein/pappai-agent-kit/sessions';
import { Account } from './account.mjs';
import { launch, launchAlone } from './launch.mjs';
import { createProject } from './project.mjs';
import { createReads } from './read.mjs';
import { Sessions } from './sessions.mjs';
import { writeTools } from './tools.mjs';
import { openTunnel } from './tunnel.mjs';
import { createTransfer } from './transfer.mjs';

const PLACE = '/tmp/pappai-claude';
const NET = '/proc/self/ns/net';
/** Whether processes of a lease have the network. It is that of the lessor, whose rights a holder cannot ask about; but a
 *  process with the network is in the same namespace as this APP, and one without it has a namespace of its own. */
const leaseNetwork = lease => new Promise((resolve, reject) => execFile('pappai', ['--as', lease, 'run', '/usr/bin/readlink', NET], {timeout: 20_000}, (error, stdout, stderr) => {
  if (!error) { resolve(stdout.trim() === readlinkSync(NET)); return; }
  let code;
  try { ({code} = JSON.parse(stderr.trim().split('\n').at(-1))); } catch { /* plain text */ }
  reject(new MethodError('agent.environment_failed', `The sandbox of the session did not start: ${code ?? error.message}`, code ? {code} : undefined));
}));

/** The backend of createAgent. baseUrl: of a gateway that stands for the servers of Anthropic; onStatus: the sign-in began or ended. */
export async function startBackend({runtime, home, version, publish, limits, onStatus, baseUrl, log = m => console.error(m)}) {
  // The path of a socket must be short, and the home of an APP may be deep.
  const net = join(PLACE, 'net'), env = baseUrl ? {ANTHROPIC_BASE_URL: baseUrl} : {};
  mkdirSync(net, {recursive: true, mode: 0o700});
  const tools = writeTools(join(home, 'tools'));
  const tunnel = await openTunnel({path: join(net, 'model.sock')});
  // Each account has a folder of its own with the sign-in, and the sessions are elsewhere. The first one is where the only one was.
  const root = join(home, 'logins'), folderOf = id => id === 'main' ? join(home, 'claude') : join(root, id), known = new Map();
  const accountOf = id => {
    if (!known.has(id)) {
      const folder = folderOf(id), made = new Account({folder, env});
      mkdirSync(folder, {recursive: true, mode: 0o700});
      known.set(id, made);
      // The one that is signed in to beside it tells only its own end.
      made.onChange((...news) => { if (id === accounts.selected) onStatus(...news); });
    }
    return known.get(id);
  };
  const gate = new Gate({turns: () => sessions.turns});
  const accounts = new Accounts({file: join(home, 'accounts.json'), root, gate, log, status: id => accountOf(id).status(), signIn: async id => accountOf(id),
    logout: async id => { if ((await accountOf(id).status()).state !== 'login_required') await accountOf(id).logout(); }, interrupt: () => sessions.interruptAll()});
  accounts.onChange(() => onStatus({}, {}));
  const index = new SessionIndex(join(home, 'sessions.sqlite'));
  const readLease = async lease => {
    let data;
    try { data = await runtime.call(lease, '$.lease.get'); } catch (e) {
      if (['pappai.not_found', 'pappai.permission_denied', 'pappai.lease_revoked'].includes(e.code)) throw new MethodError('lease_revoked', 'The lease of the session is closed');
      throw e;
    }
    if (data.suspended) throw new MethodError('lease_suspended', 'The lease of the session is suspended');
  };
  const sessions = new Sessions({home, version, windows: join(PLACE, 'windows'), index, limits, publish, readLease, network: leaseNetwork, project: createProject(), onExpired: id => accountOf(id).expired(), gate, account: () => accounts.selected, log,
    launch: ({lease, session, folder, cwd, network, args, window, account}) => !lease ? launchAlone({args, home: folder, login: folderOf(account), cwd, env}) : launch({lease, session, cwd, args, window, home: folder, login: folderOf(account), tools, ...(network ? {} : {tunnel: net}), env})});
  accountOf(accounts.selected);
  // The end of a turn is told to the owner of its session.
  await learnLessors(runtime, index);
  sessions.recover();
  void sweepLeases(runtime, index, row => sessions.delete(row)).then(() => sessions.sweep()).catch(e => log(`old sessions were not cleared: ${e.code ?? e.message}`));
  // An APP that only signs in, or works with the account of another one, keeps its old sessions.
  const sweepUnbound = async () => limits().unboundDays === Infinity ? undefined : sessions.sweepUnbound(limits().unboundDays).catch(e => log(`unused sessions were not deleted: ${e.code ?? e.message}`));
  void sweepUnbound();
  const daily = setInterval(sweepUnbound, 24 * 60 * 60_000);
  daily.unref();
  return {
    transfer: createTransfer({transcript: s => sessions.transcript(s), usage: row => sessions.usage(row.session) ?? row.state.usage}),
    get account() { return accountOf(accounts.selected); }, accounts, index, sessions, reads: createReads({index, transcript: s => sessions.transcript(s), running: s => sessions.running(s), usage: s => sessions.usage(s), open: s => sessions.open(s)}),
    status: async () => ({...await accountOf(accounts.selected).status(), ...(accounts.switching ? {switching: {turns: accounts.switching.turns}} : {}), version}),
    models: () => accountOf(accounts.selected).models(),
    openTerminal: ({row, access, lent, cwd}) => sessions.window(row, {access, lent, cwd}),
    async stop(options) { clearInterval(daily); await sessions.stop(options); await tunnel.close(); index.close(); },
  };
}
