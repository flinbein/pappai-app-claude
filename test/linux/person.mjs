// A person at claude.terminal: the form and the real program on a real terminal.
import { spawn } from 'node:child_process';
import { PKGS, sleep, until } from './claude-world.ts';
// @ts-ignore: comes with the image
const { default: xterm } = await import(`${PKGS}/node_modules/@xterm/headless/lib-headless/xterm-headless.js`);

export const ALL = {files: true, rpc: true, exec: true, delegate: 1};
/** claude.terminal of an APP, as somebody. lend: a lease for the call. kitty: the terminal shows images. */
export function terminal(t, c, app, {lend, kitty = false} = {}) {
  const term = new xterm.Terminal({rows: 40, cols: 110, allowProposedApi: true});
  const child = spawn('python3', [`${PKGS}/tests/terminal.py`, '40', '110', 'pappai', '--as', c.id, 'call', app, 'claude.terminal', ...(lend ? ['--lease', JSON.stringify(lend)] : []), '--tty'], {stdio: ['pipe', 'pipe', 'inherit']});
  t.after(() => child.kill('SIGKILL'));
  const w = {raw: '', code: undefined, type: s => child.stdin.write(s), kill: () => child.kill('SIGKILL')};
  child.on('close', code => { w.code = code; });
  child.stdout.on('data', d => { w.raw += d.toString('latin1'); term.write(d); });
  term.onData(d => child.stdin.write(kitty ? d.replace('\x1b[?1;2c', '\x1b_Gi=31;OK\x1b\\\x1b[?62;22c') : d));
  w.screen = () => Array.from({length: term.rows}, (_, i) => term.buffer.active.getLine(term.buffer.active.viewportY + i)?.translateToString(true) ?? '').join('\n').replace(/(\n\s*){2,}/g, '\n');
  w.see = async (what, ms = 20_000) => { try { return await until(`${what}`, () => { const s = w.screen(); return (typeof what === 'string' ? s.includes(what) : what.test(s)) && s; }, ms); } catch (e) { console.error(process.env.RAW ? w.raw.slice(-6000).replace(/\x1b/g, '~') : ''); throw new Error(`${e.message} (code ${w.code})\n${w.screen()}`); } };
  // The program takes a line that comes at once with its Enter for a pasted one.
  w.send = async text => { w.type(text); await sleep(250); w.type('\r'); };
  w.ready = () => w.see(/Claude Code v[\s\S]*shift\+tab/);
  const row = i => term.buffer.active.getLine(term.buffer.active.viewportY + i)?.translateToString(true) ?? '';
  /** Clicks on a text of the form, the last one with it; down: so many lines below. */
  w.click = async (text, {down = 0, right = 0} = {}) => {
    await w.see(text);
    // Something else may still be moving it.
    await sleep(150);
    const y = Array.from({length: term.rows}, (_, i) => i).findLast(i => row(i).includes(text)), at = `${row(y).lastIndexOf(text) + 2 + right};${y + down + 1}`;
    w.type(`\x1b[<0;${at}M`); w.type(`\x1b[<0;${at}m`);
    await sleep(150);
  };
  /** Goes to a page: its name stands first in the navigation. */
  w.page = async name => {
    await sleep(150);
    const y = Array.from({length: term.rows}, (_, i) => i).find(i => row(i).slice(0, 26).includes(name)), at = `${row(y).indexOf(name) + 2};${y + 1}`;
    w.type(`\x1b[<0;${at}M`); w.type(`\x1b[<0;${at}m`);
    await sleep(150);
  };
  /** From the empty list, or the page of a new session, to the program. */
  w.start = async (cwd, {instructions} = {}) => {
    await w.see(/no sessions yet|Search/);
    await w.page('New session');
    // The folder is found with a process of the lease.
    await w.see(/Folder[\s\S]*│ \//);
    await w.click('Folder', {down: 2});
    w.type('\x05\x15'); await sleep(100); w.type(cwd); await w.see(cwd);
    w.type('\t\t'); await sleep(100); if (instructions) w.type(instructions);
    w.type('\t'); await sleep(100); w.type('\r');
    return w.ready();
  };
  /** Opens a session of the list; without a title the one that is chosen already. */
  w.choose = async title => {
    if (title) {
      await w.see(title);
      if (title !== 'Untitled') { await w.click('Search', {down: 2}); w.type(title); await sleep(600); w.type('\t'); await sleep(100); }
      w.type('\r');
      await w.see('Delete');
      await sleep(400);
    }
    w.type('\r');
  };
  w.quit = async () => { await w.send('/exit'); return w.see('Search'); };
  w.end = () => until('the end', () => w.code !== undefined);
  return w;
}
