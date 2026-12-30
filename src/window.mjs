// The terminal program of Claude Code on one session, in the sandbox of its lease. It writes the history itself, so while a
// window is open nothing else works in the session.
import { execFile, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { LOCK, TOOLS, WINDOW, settings as rules } from './launch.mjs';
import { socketServers } from './mcp.mjs';

// A plugin may start programs beside the sign-in, and a person can add one from any folder.
const POLICY = JSON.stringify({strictKnownMarketplaces: [], disableAllHooks: true});
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/, LOCK_MS = 5000;
const readJson = path => { try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return {}; } };
const writeJson = (path, value) => writeFileSync(path, JSON.stringify(value, null, 2), {mode: 0o600});

/** Resolves to true when no program of a window holds the folder of a session, or to false when one stays. */
export async function released(folder) {
  // The flock of the image cannot wait by itself.
  for (const end = Date.now() + LOCK_MS; ; await new Promise(r => setTimeout(r, 50))) {
    if (await new Promise(resolve => execFile('flock', ['-n', join(folder, LOCK), 'true'], error => resolve(!error)))) return true;
    if (Date.now() > end) return false;
  }
}

/** What the person changed for this session with /model and /effort. The program keeps it as a default of its folder. */
export function choices(folder) {
  const {model, modelSettings = {}} = readJson(join(folder, 'settings.json'));
  // An effort for each model; a session has one, so the last that was chosen counts.
  const effort = Object.values(modelSettings).findLast(s => typeof s?.effortLevel === 'string')?.effortLevel;
  return {...(typeof model === 'string' ? {model} : {}), ...(effort ? {effort} : {})};
}
function forgetChoices(folder) {
  const path = join(folder, 'settings.json'), {model: _, modelSettings: __, ...rest} = readJson(path);
  writeJson(path, rest);
}
/** The name that the person gave to a session with /rename. */
export const titleOf = transcript => { const {customTitle} = readJson(join(transcript.replace(/\.jsonl$/, ''), 'custom-title.json')); return typeof customTitle === 'string' ? customTitle.slice(0, 200) : null; };

/** Transcripts of other sessions in the folder of one: /clear and /branch make them. */
export function strays(folder, session) {
  const projects = join(folder, 'projects'), found = [];
  let folders = [];
  try { folders = readdirSync(projects); } catch { /* nothing was said yet */ }
  for (const name of folders) for (const file of readdirSync(join(projects, name))) {
    const id = basename(file, '.jsonl');
    if (file.endsWith('.jsonl') && UUID.test(id) && id !== session) found.push({session: id, path: join(projects, name, file)});
  }
  return found;
}
/** Moves such a transcript, and the folder that belongs to it, into the folder of a session of its own. */
export function moveTranscript(path, folder) {
  const place = join(folder, 'projects', basename(dirname(path)));
  mkdirSync(place, {recursive: true, mode: 0o700});
  renameSync(path, join(place, basename(path)));
  const more = path.replace(/\.jsonl$/, '');
  try { renameSync(more, join(place, basename(more))); } catch { /* it has none */ }
}

/** The files of windows of an APP that died: its /tmp stays. */
export function clearWindows(place) { rmSync(place, {recursive: true, force: true}); }

/**
 * @param {{session: string, resume: boolean, folder: string, cwd: string, place: string, settings: object, instructions: string, network: boolean, servers: object[], launch(of: {args: string[], window: string}): object}} options
 *   folder: of the session; place: where the files of windows are; servers: of openServers
 */
export async function openWindow({session, resume, folder, cwd, place, settings, instructions, network, servers, launch}) {
  mkdirSync(place, {recursive: true, mode: 0o700});
  const dir = mkdtempSync(join(place, 'w'));
  let mcp;
  const clear = () => { mcp?.close(); spawn('rm', ['-rf', '--', dir], {stdio: 'ignore'}).on('error', () => {}); };
  try {
    mcp = await socketServers(servers, dir);
    writeJson(join(dir, 'settings.json'), {...rules({network, mcp: servers.map(s => s.name), window: true}), fallbackModel: ['default']});
    writeJson(join(dir, 'mcp.json'), {mcpServers: Object.fromEntries(mcp.servers.map(({name, socket}) => [name, {type: 'stdio', command: process.execPath, args: [`${TOOLS}/pipe.mjs`, `${WINDOW}/${socket}`]}]))});
    writeFileSync(join(dir, 'instructions.md'), instructions);
    forgetChoices(folder);
    // Without these the program begins with questions about its colours and about trust in the folder. In a repository
    // it wants the trust of the root of that repository, and that of / does not count.
    const state = readJson(join(folder, '.claude.json')), trusted = {};
    for (let at = cwd; ; at = dirname(at)) { trusted[at] = {...state.projects?.[at], hasTrustDialogAccepted: true}; if (at === dirname(at)) break; }
    writeJson(join(folder, '.claude.json'), {...state, hasCompletedOnboarding: true, projects: {...state.projects, ...trusted}});
    const args = [resume ? '--resume' : '--session-id', session, ...(settings.model ? ['--model', settings.model] : []), ...(settings.effort ? ['--effort', settings.effort] : []),
      '--settings', `${WINDOW}/settings.json`, '--managed-settings', POLICY, '--setting-sources', 'user', '--strict-mcp-config', '--mcp-config', `${WINDOW}/mcp.json`, '--permission-mode', 'dontAsk',
      ...(instructions ? ['--append-system-prompt-file', `${WINDOW}/instructions.md`] : [])];
    return {...launch({args, window: dir}), clear};
  } catch (e) { clear(); throw e; }
}
