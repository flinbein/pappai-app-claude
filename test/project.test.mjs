import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { OperationError } from '@flinbein/pappai-agent-kit/runtime';
import { copyOfSkill, createProject } from '../src/project.mjs';
import { setup, test } from './helpers.mjs';

/** What a lease that opens everything answers. */
const open = async () => {
  const at = run => async path => { try { return run(path); } catch { throw new OperationError({code: 'pappai.not_found'}); } };
  const type = path => statSync(path).isDirectory() ? 'directory' : 'file';
  return {read: at(readFileSync), stat: at(path => ({type: type(path)})), list: at(path => ({entries: readdirSync(path).map(name => ({name, type: type(join(path, name))}))})), close() {}};
};
const write = (root, files) => { for (const [path, text] of Object.entries(files)) { mkdirSync(dirname(join(root, path)), {recursive: true}); writeFileSync(join(root, path), text); } };
const skill = (name, text) => `---\nname: ${name}\ndescription: How to ${name}\n---\n${text}\n`;

test('a copy of a skill names the place of its files', () => {
  assert.equal(copyOfSkill('---\nname: a\n---\nRun ${CLAUDE_SKILL_DIR}/x.sh\n', '/p/a'), '---\nname: a\n---\nThe files of this skill are in /p/a, whatever base directory is named. Read them there.\n\nRun /p/a/x.sh\n');
  assert.equal(copyOfSkill('Do it\n', '/p/a'), 'Do it\n\nThe files of this skill are in /p/a, whatever base directory is named. Read them there.\n');
});

test('instructions and skills of the project reach the model, those of the program do not', async t => {
  const w = await setup(t, {project: createProject({open})}), settings = {cwd: w.project, model: 'claude-haiku-5-5', project: {instructions: true, skills: true}, skills: ['/none']};
  write(w.project, {'.git/HEAD': '', 'AGENTS.md': 'Say MARZIPAN.', 'CLAUDE.md': 'Say NOUGAT.', '.agents/skills/bake/SKILL.md': skill('bake', 'Use the OVEN.'), '.claude/skills/knead/SKILL.md': skill('knead', 'Use HANDS.')});
  const {session, warnings} = await w.sessions.create({lessor: 'ann', lease: 'L1', settings, access: {mcpLease: null, mcp: [], pappai: false}}), row = w.index.get(session);
  assert.deepEqual(warnings, [{path: '/none', code: 'pappai.not_found'}]);
  assert.equal((await w.run(row, 'tool Skill {"skill":"bake"}')).status, 'completed');
  const [first] = w.provider.requests, seen = JSON.stringify(w.provider.requests);
  assert.match(JSON.stringify(first.system), /MARZIPAN/);
  assert.ok(!seen.includes('NOUGAT'));
  for (const name of ['bake', 'knead']) assert.ok(JSON.stringify(first).includes(`How to ${name}`), name);
  assert.ok(!/update-config|claude-api|dataviz|plugin-authoring/.test(JSON.stringify(first)), 'skills of the program');
  assert.match(seen, /Use the OVEN/);
  assert.ok(seen.includes(`The files of this skill are in ${w.project}/.agents/skills/bake`));
});

test('switched off, nothing of the project is told', async t => {
  const w = await setup(t, {project: createProject({open})}), settings = {cwd: w.project, model: 'claude-haiku-5-5', project: {instructions: false, skills: false}, skills: []};
  write(w.project, {'AGENTS.md': 'Say MARZIPAN.', 'CLAUDE.md': 'Say NOUGAT.', '.claude/skills/knead/SKILL.md': skill('knead', 'Use HANDS.')});
  await w.run(await w.create({settings}), 'hello');
  assert.ok(!/MARZIPAN|NOUGAT|How to knead/.test(JSON.stringify(w.provider.requests)));
});

test('a new process sees the project as it is then', async t => {
  const w = await setup(t, {project: createProject({open}), idleMs: 100}), row = await w.create({settings: {cwd: w.project, model: 'claude-haiku-5-5', project: {instructions: true, skills: true}, skills: []}});
  write(w.project, {'AGENTS.md': 'Say ONE.', '.claude/skills/old/SKILL.md': skill('old', 'x')});
  await w.run(row, 'hello');
  writeFileSync(join(w.project, 'AGENTS.md'), 'Say TWO.');
  write(w.project, {'.claude/skills/new/SKILL.md': skill('new', 'x')});
  await new Promise(r => setTimeout(r, 1000));
  await w.run(row, 'again');
  assert.equal(w.started.length, 2);
  assert.match(JSON.stringify(w.provider.requests.at(-1).system), /TWO/);
  assert.ok(existsSync(join(w.sessions.folder(row.session), 'skills', 'new', 'SKILL.md')));
});
