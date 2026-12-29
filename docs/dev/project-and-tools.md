# Project files, skills and MCP

**Claude Code reads nothing of a project itself**: only its own folder counts as a source of settings (`settingSources: ['user']`). In the project it would also take settings and hooks that nobody checked, and it follows links, which in its sandbox could lead to the sign-in. So the APP reads the project with the rights of the lease, before each start of a process (`src/project.mjs`):

- Instructions are `AGENTS.md` of every folder from the root of the repository to `cwd`, `CLAUDE.md` where it is missing, at most 32 KiB together. They go into the system prompt before the instructions of the settings.
- Skills are copies of `SKILL.md` in the folder of the session. The other files stay in the project: the copy names their place, and `${CLAUDE_SKILL_DIR}` is replaced with it. Commands inside a skill (`!`) are not run.
- A process that runs keeps what it was started with. After 10 idle minutes the next message starts a new one.
- The skills that come with the program are off: they configure Claude Code itself or act outside of the lease.

**MCP servers live in the process of the APP** (`src/mcp.mjs`, on `mcp` of the kit). The SDK carries their messages through the pipe of the program. So a lease without a network needs no opening, the program sees neither addresses nor tokens, and nothing in the sandbox can use a connection in its place.

- The program does not come back to a server that failed at the start. A server that is away is therefore an empty one; every message tries it again, and `list_changed` brings its tools.
- The tools of `pappai` are always loaded. Those of the connections may be found by the search for tools, as the program decides.
- A call may take an hour, because a person may have to choose a file.

**Files for a person.** The shell of the agent is `pappai run --rpc` through the lease of the session, so `pappai upload` and `pappai download` work wherever the lease has a terminal: when a person opened the window with their own permissions. `pappai_send_file` and `pappai_request_file` are listed only there. A lasting lease belongs to no terminal: the commands fail at once, and the tools are missing. A command in the shell waits two minutes unless the agent asks for more, at most ten; the tools wait an hour.
