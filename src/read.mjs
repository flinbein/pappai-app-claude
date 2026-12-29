// What can be read of a session. Nothing here starts a process.
import { statSync } from 'node:fs';
import { MethodError } from '@flinbein/pappai-agent-kit/runtime';
import { readHistory, readTurn } from './history.mjs';

/** The index keeps only that a turn was cut, not by what. */
export const CUT = 'Claude Code or this APP ended during the turn';

export function createReads({index, transcript, running = () => [], usage: used = () => null, open = () => false}) {
  const summary = row => ({
    session: row.session, title: row.title, ...(row.preview !== null ? {preview: row.preview} : {}), createdAt: row.createdAt, updatedAt: row.updatedAt,
    turn: row.turn ? {id: row.turn, state: 'working'} : row.state.lastTurn ? {id: row.state.lastTurn, state: 'ended'} : null,
    ...(open(row.session) ? {window: true} : {}),
  });
  const size = ({session}) => { try { return statSync(transcript(session)).size; } catch { return 0; } };
  const describe = (row, {id, startedAt, endedAt, end}) => {
    if (row.turn === id) return {state: 'working', startedAt};
    const ended = {state: 'ended', startedAt, endedAt};
    if (index.wasCut(row.session, id)) return {...ended, status: 'failed', error: CUT};
    // A turn without an end was interrupted so that the process ended with it.
    return {...ended, status: end?.status ?? 'interrupted', ...(end?.error ? {error: end.error} : {})};
  };
  return {
    size,
    /** leases: for the list of a terminal, which says with what a session works. */
    list({leases = false, ...page}) {
      const {rows, cursor} = index.list(page);
      return {sessions: rows.map(r => ({...summary(r), ...(leases ? {lease: r.lease, cwd: r.settings.cwd ?? null} : {})})), ...(cursor ? {cursor} : {})};
    },
    get(row) {
      const {mcp = [], forkedFrom} = row.state, {tokens, window} = used(row.session) ?? row.state.usage ?? {};
      return {...summary(row), settings: row.settings, ...(forkedFrom ? {forkedFrom} : {}), lease: row.lease, ...(tokens ? {usage: {tokens, ...(window ? {window} : {})}} : {}), size: size(row), mcp};
    },
    async history(row, page) {
      const {turns, ...answer} = await readHistory(transcript(row.session), row.session, page, running(row.session), row.state.compactions);
      return {...answer, turns: Object.fromEntries(turns.map(t => [t.id, describe(row, t)]))};
    },
    async turn(row, id) {
      const found = await readTurn(transcript(row.session), id, row.state.compactions);
      if (found) { const state = describe(row, found); return {turn: id, ...state, ...(state.status === 'completed' && found.end.output !== undefined ? {output: found.end.output} : {})}; }
      // The program has not written the message yet, or died before it did.
      if (row.turn === id) return {turn: id, state: 'working'};
      if (index.wasCut(row.session, id)) return {turn: id, state: 'ended', status: 'failed', error: CUT};
      if (row.state.lastTurn === id) return {turn: id, state: 'ended', status: 'interrupted'};
      throw new MethodError('agent.turn_not_found', 'No such turn in this session');
    },
  };
}
