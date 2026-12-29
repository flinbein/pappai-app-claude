// The instructions and skills of a project. Claude Code would read them itself, together with settings and hooks that
// nobody checked, and through links that lead to its own sign-in. So this APP reads them with the rights of the lease and
// gives it copies.
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { leaseFiles } from '@flinbein/pappai-agent-kit/files';
import { findSkills, readInstructions } from '@flinbein/pappai-agent-kit/project';

const SKILL_BYTES = 256 * 1024;

/** SKILL.md for a copy whose other files stay where they are. The program calls its own folder the base of the skill. */
export function copyOfSkill(text, path) {
  const note = `The files of this skill are in ${path}, whatever base directory is named. Read them there.`;
  const all = text.replaceAll('${CLAUDE_SKILL_DIR}', path), [head] = /^\ufeff?---\r?\n.*?\n---[ \t]*(\r?\n|$)/s.exec(all) ?? [];
  // Without a header the first lines of the text describe the skill.
  return head ? `${head.trimEnd()}\n${note}\n\n${all.slice(head.length)}` : `${all.trimEnd()}\n\n${note}\n`;
}

export const createProject = ({open = leaseFiles} = {}) => {
  const using = async (lease, run) => { const files = await open(lease); try { return await run(files); } finally { files.close(); } };
  return {
    /** For the answer of create: folders of skills that cannot be read. */
    check: ({lease, settings}) => using(lease, async files => (await findSkills(files, settings)).warnings),
    /** Writes the skills into the folder of the session and returns the instructions. */
    prepare: ({lease, settings, folder}) => using(lease, async files => {
      const [{skills}, instructions] = await Promise.all([findSkills(files, settings), readInstructions(files, settings)]), place = join(folder, 'skills');
      await rm(place, {recursive: true, force: true});
      await Promise.all(skills.map(async ({name, path}) => {
        const text = await files.read(`${path}/SKILL.md`, {limit: SKILL_BYTES}).catch(() => null);
        if (text === null) return;
        await mkdir(join(place, name), {recursive: true, mode: 0o700});
        await writeFile(join(place, name, 'SKILL.md'), copyOfSkill(text.toString(), path));
      }));
      return instructions.map(({path, text}) => `Instructions of the project, from ${path}:\n\n${text}`).join('\n\n');
    }),
  };
};
