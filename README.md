# pappai-app-claude

A [pappai](https://github.com/flinbein/pappai) APP that runs [Claude Code](https://code.claude.com/docs) sessions with a Claude subscription for its owner and the owner's other APPs. The agent works in the sandbox of a lease that its caller gives: it sees the files, processes and network of that lease and never the sign-in.

The methods `agent.*` and `account.*` are those of [pappai-app-codex](https://github.com/flinbein/pappai-app-codex), so a router can work with both and move a conversation from one to the other.

**The subscription is for its owner alone.** Give this APP and its profiles only to your own applications and agents, not to other people.

## Install

The package needs Node 26.4 or later inside pappai. Install it once in a folder of the workspace, for example `/workspace/pkgs`:

```sh
npm install --prefix /workspace/pkgs @flinbein/pappai-app-claude
```

Do not leave out the optional packages: one of them is Claude Code itself.

Create an APP that can read this folder. Its team, and every team above, must open the folders and allow the permissions below. **Give the APP a private folder as `HOME`**, which no other node opens: the sign-in and the history of the sessions are kept there, in `.pappai-claude/NODE_ID`. For example, with the file keys `code` (`/pkgs`, `R`) and `home` (a folder of its own, `RW`):

```json
{"vars": {"HOME": [{"$key": "home"}]}}
```

Then configure and start it:

```sh
pappai setup APP -- node /workspace/pkgs/node_modules/@flinbein/pappai-app-claude/bin/setup.mjs
pappai call APP '$.lifecycle.start'
```

To update, install the new version, run `setup.mjs` again and restart the APP. The sign-in and the sessions stay. A clone of the APP starts without them.

## The main APP and its profiles

One APP, the **main** one, signs in and holds the sessions. **Profiles** are more APPs from the same package. Each has its own callers, MCP connections and default settings and uses the account of the main APP through a lease. A profile sees only its own sessions. Update them together. One APP alone is enough if you need no profiles.

### Sign in

The main APP needs these permissions, the last one for each profile:

```json
[{"network": true}, {"node": ".", "events": ["agent.status.changed", "account.**"]}, {"node": "PROFILE_APP", "lease": true}]
```

A running APP gets no network from a new permission: restart it after you allow `{"network": true}`.

Open [`claude.terminal`](#in-the-terminal) of the main APP. Without a sign-in it opens on the page **Account**. **Sign in** runs `claude auth login` in the same window: open the address that it shows, sign in, and paste the code if it asks for one. **Sign out** keeps the sessions. There is no way to sign in without a terminal.

### Several accounts

The APP can be signed in with several Claude accounts and works with one of them. Its sessions, its profiles and their callers all use the one that is selected, and every session goes on with it.

On the page **Account**, **Add an account** signs in to one more while the present one goes on working. **Use** selects an account, **Sign out** leaves only that one. The methods do the same, except for signing in:

```sh
pappai call APP claude.accounts.list
pappai call APP claude.accounts.select '{"account": "ID_OR_EMAIL"}'
pappai call APP claude.accounts.logout '{"account": "ID_OR_EMAIL"}'
```

- **A switch waits for the turns that run.** `select` then answers `{"state": "waiting", "turns": 2}`, and `claude.accounts.list` shows `switching` until it is done. A message to a running turn still joins it; new turns wait and run with the new account.
- **Switch now**, or `"interrupt": true`, interrupts the running turns instead. **Stay**, or selecting the present account, takes the switch back.
- A new turn waits up to four minutes and then fails with `agent.busy`. It is dropped when its caller leaves, or with `agent.session.interrupt`.
- A window of Claude Code that is open keeps the account that it was opened with, and the switch does not wait for it.
- The APP never switches by itself, also not when the limits of an account are used up.

### Add a profile

1. Install a second APP the same way, with a `HOME` of its own and the permission `{"node": "MAIN_APP", "lease": true}`.
2. In `claude.terminal` of the main APP, open **Account**, choose **Share with an APP…** and the profile.
3. In `claude.terminal` of the profile, open **Account**, choose **Show the accounts** and the main APP.

**Stop** on the same page of the main APP closes the lease, which deletes all sessions of that profile. A profile refuses the account of another provider, such as Codex.

### Configuration

The pages **Connections**, **Settings** and **Limits** change the configuration; `Ctrl+S` saves all of them. Settings are for new sessions, connections and `pappai` count from the next turn, limits at once. `agent.config.set` replaces the whole configuration:

| Field | Meaning |
| --- | --- |
| `account` | `"self"` or `{"lease": "LEASE_ID"}` |
| `mcp` | MCP connections for the agent: `[{"node": "MCP_APP", "tools": {"readOnly": true}}]`, see [pappai-app-mcp](https://github.com/flinbein/pappai-app-mcp). This APP needs `{"node": "MCP_APP", "methods": "mcp.use"}` for each |
| `pappai` | Give the agent the pappai tools, with the rights of its lease. `true` by default |
| `defaults` | Settings of new sessions, and `strict`: fail when an MCP connection is not available |
| `limits` | Main APP only: `maxSessionSize` (`"200MB"`), `maxActiveTurns` (4), `unboundDays` (30): a session without a lease of its own is deleted after so many days without use |

### A model that the account does not have

When Anthropic refuses the model of a session, because it was taken away, the account does not have it or it is overloaded, Claude Code answers that turn with the default model of the account. The next turn tries the chosen model again.

## Work with sessions

A caller needs `{"node": "APP", "methods": "agent.**", "events": "agent.**", "lease": true}`. First it lends the APP the files and rights that the agent may use:

```sh
pappai call 'CALLER/+' '$.new.lease' '{"name": "session", "to": ["APP"], "delegate": 1, "exec": true, "files": true, "rpc": []}'
pappai call APP agent.session.create '{"lease": "LEASE_ID", "settings": {"cwd": "/workspace/project"}}'
pappai call APP agent.session.run '{"session": "SESSION_ID", "input": "Fix the failing test"}'
```

- **Set `cwd`.** Without it the agent starts in `/tmp` and loads no instructions or skills.
- `agent.session.send` does not wait. While a turn runs, the message joins it. The events `agent.session.turn` and `agent.session.turn.output` report the end.
- `agent.session.history` reads messages and actions in pages. It shows which tools ran, not their output.
- `agent.execute` runs one task in a session that is deleted afterwards. Without a lease the agent only answers.
- Closing the lease deletes the session; suspending it stops the turn and keeps the session.
- A lease needs `exec` and, in a profile, `delegate` of at least 1. It needs no network: the agent then has none, and Claude Code reaches only its own service.

`pappai help APP --doc` describes every method.

### Move a session to another APP

A session can go to another APP that runs agents, such as [pappai-app-codex](https://github.com/flinbein/pappai-app-codex), or to one with another account:

```sh
pappai call APP agent.session.export '{"session": "SESSION_ID"}'
pappai call APP agent.session.export '{"session": "SESSION_ID", "format": "FORMAT"}' --stdout |
  pappai call OTHER_APP agent.session.import '{"lease": "LEASE_ID", "settings": {"cwd": "/workspace/project"}}' --stdin
```

Without `format` nothing is moved: the answer has the formats of this session, the best first, with their size and what each one loses. `agent.status` of the other APP says in `transfer.takes` what it can read.

| Format | Between | What the new session does not get |
| --- | --- | --- |
| `claude/anthropic` | Claude APPs | The instructions, and the text of files that a person attached with `@` in a window: the message still names them |
| `history` | All agents | All of that, the reasoning and the images. After a compaction it begins with the summary |

- The new session has the lease, settings, instructions and MCP connections of its new place, and no access to the old folder. Give it a lease that opens the same files if it has to go on with them.
- The old session stays. Delete it when the new one works.
- **A package holds everything that the session has read**, also the output of commands and the contents of files. Whoever gets it, and the provider of the new agent, can read all of that.
- The answer is `agent.busy` while a turn runs, `agent.session_in_use` while the session is open in a window, and `agent.session_too_large` when the new session would be larger than `limits.maxSessionSize`. An import that is cut leaves nothing.
- `claude.sessions.list` and `claude.sessions.export` do the same for every session of the APP, also those of its terminal. Allow them only to those who may use `claude.terminal`.
- In the terminal the page [Import](#import-a-session-in-the-terminal) does all of this.

## In the terminal

`claude.terminal` shows the sessions, the account, connections, settings and limits, and opens a session in the terminal program of Claude Code. When you leave it with `/exit`, the list comes back.

```sh
pappai call APP claude.terminal --lease '{"files": true, "rpc": true, "exec": true, "delegate": 1}' --tty
```

In the pappai panel, open the method and choose **Run with your permissions**. It needs the permission `{"node": "APP", "methods": "claude.terminal", "lease": true}`.

- **With a lease for the call**, a new session has no lease of its own: the agent works with what the call lends while the window is open. It opens again from any call that lends one, and `agent.session.*` does not see it.
- **Without it**, a new session needs one of your lasting leases and keeps it for good.
- **A session is either at work or open.** While it is open in a window, the methods answer `agent.session_in_use`, and a second window does not open. When a turn runs, the form offers to wait for its end or to interrupt it.
- `/clear` and `/branch` make more sessions with the same rights. They appear in the list when the window closes, as do the title of `/rename` and the model and effort of `/model` and `/effort`.
- `!` commands run in the sandbox of the lease.
- Plugins, hooks, `/login` and `/logout` are off in a window.
- **Images:** with the cursor on `[Image #1]` the program shows a preview, in the pappai panel and in terminals with the images of kitty. For this a window sends the usual telemetry of Claude Code to Anthropic; work through the methods sends none.

The terminal needs a pappai built from its `master` of 29 December 2026 or later, and for images a panel of the same day.

### Import a session in the terminal

The page **Import** brings a session of another agent APP here. Choose the APP and the session; the page then says what goes over, what stays behind, how large it is, and with which model and provider it goes on. When it goes to another provider, a warning says so. The best format is chosen, and **What goes over** can lower it to the history. When a format is refused, the form asks before it takes the next one.

- The other APP is read with what you lend, so start the method with **Run with your permissions**. You need `agent.status` there and either its `NAME.sessions.**`, such as `claude.sessions.**`, for all its sessions or `agent.session.*` for your own. An APP is listed only if you may discover it.
- The imported session has no lease of its own, as every new session of such a window. For one with a lasting lease use `agent.session.import`.
- The old session stays. It cannot be read while a turn runs or, in Claude, while it is open in a window.

## Who gets which rights

- **`agent.session.*` works only with your own sessions**: those on a lease that you gave. A session of somebody else looks like a missing one.
- **Whoever may call `claude.terminal` reads, continues, exports and deletes every session of the APP, each with the lease of that session, and changes its settings and account.** That of the main APP opens the sessions of all its profiles.
- **Whoever may call a profile uses its MCP connections.** The lease of the caller does not limit them.
- **Whoever may call `agent.status`, also of a profile, sees the e-mail address and the plan of the account.**
- The agent cannot read the sign-in, the history of other sessions or the files of the APP.

## Instructions and skills

With `cwd` set, the agent loads instructions and skills from the root of the repository down to `cwd`, with the rights of the lease, in the format that Codex shares: see [the table there](https://github.com/flinbein/pappai-app-codex#instructions-and-skills). Unlike Claude Code by itself, this APP reads `AGENTS.md` first and `CLAUDE.md` where it is missing. Settings, hooks, plugins and MCP servers of the project are not loaded: they would run beside the sign-in. `"project": {"instructions": false, "skills": false}` turns either off, and `"skills": ["/path"]` adds folders.

## Limits

- When the APP restarts, a running turn ends as `failed`. The session goes on with the next message.
- It draws no images: `imagegen` belongs to Codex.

## Develop

`sh test/run.sh` runs the tests with the real Claude Code in Docker and a stand-in for Anthropic. `sh test/linux/run.sh PAPPAI_SOURCE` installs the packages in the controller's image and tests them in the real sandboxes. Both need `pappai-agent-kit` and `pappai-tui` next to this folder. Decisions are in `docs/dev`: [windows](docs/dev/window.md), [history](docs/dev/history.md), [project and tools](docs/dev/project-and-tools.md), [copies and tasks](docs/dev/copies-and-tasks.md), [sessions between APPs](docs/dev/transfer.md), [several accounts](docs/dev/accounts.md), [timings](docs/dev/timing.md).
