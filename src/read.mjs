// What can be read of a session. Nothing here starts a process.
import { statSync } from 'node:fs';

export function createReads({index, transcript, usage: used = () => null}) {
  const summary = row => ({
    session: row.session, title: row.title, ...(row.preview !== null ? {preview: row.preview} : {}), createdAt: row.createdAt, updatedAt: row.updatedAt,
    turn: row.turn ? {id: row.turn, state: 'working'} : row.state.lastTurn ? {id: row.state.lastTurn, state: 'ended'} : null,
  });
  const size = ({session}) => { try { return statSync(transcript(session)).size; } catch { return 0; } };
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
  };
}
