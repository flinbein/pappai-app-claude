# Windows

`claude.terminal` shows the form of the kit and then runs the terminal program of Claude Code itself, in the sandbox of the lease of the session. `src/window.mjs` prepares it, `sessions.window()` opens and closes it.

**A session is either at work or open.** The program writes the history itself, so a second writer would break it. While a window is open, `send`, `run`, `compact` and `interrupt` answer `agent.session_in_use`; `fork` and `handoff` read the file and work. A window does not open during a turn: `agent.busy` names the turn, and the form offers to wait or to interrupt it. `session.get` has `window: true`, and `sessions.changed` tells about the opening and the closing. A window has no turn events.

**A lock tells when the program is gone.** The call may end before the program does. The program inherits a descriptor with a `flock` on `.window` in the folder of the session, so the session is free only when no process holds it. If one stays longer than 5 seconds, the APP logs that and does not read the file.

**What the APP takes over at the end:** the last turn, the preview, the use of the context, the title of `/rename`, and the model and effort of `/model` and `/effort`. The program keeps the last two as defaults of its folder, and the effort for each model; a session has one, so the last counts.

**`/clear` and `/branch` begin other sessions in the same folder.** Each gets a folder of its own, with the lease, settings and owner of the first. The start of the APP does the same for windows that were open when it died.

**Connections go through sockets.** A lease may have no network, and the servers live in the APP. `claude` starts `pipe.mjs` for each server, which passes the messages to a socket in `/run/claude/window`. The sockets are under `/tmp`, because the path of a socket may have only 107 bytes.

**Images.** The program previews an attached image when the cursor stands on `[Image #1]`. It needs a terminal with the images of kitty placed with characters, `CLAUDE_CODE_FORCE_TERMINAL_IMAGES`, the full screen of `CLAUDE_CODE_NO_FLICKER`, and a feature flag that Anthropic serves. `DISABLE_TELEMETRY` also stops the flags, so a window runs without it and sends the usual telemetry of Claude Code; work through the methods sends none.

## The sign-in in a window

The sign-in is in the sandbox, so nothing that the person or the owner of the lease chooses may run beside it:

- Only a few variables of the lease reach `claude`: others could load a library, or lead it through a proxy. `LD_PRELOAD` and `LD_LIBRARY_PATH` are emptied before the first shell.
- `!` and the tool Bash run in another sandbox, without `/run/claude`.
- `@` and the file tools are refused there by the permission rules.
- `--managed-settings` allows no marketplaces and no hooks: a plugin could start a program. Settings of the user can be changed in the window, these cannot.
- `/login` and `/logout` are off. The owner of the account signs in on the page Account, where `claude auth login` runs in the APP and not in a lease.

The terminal of pappai finds `python3` with the `PATH` of the program that it starts, so `--env PATH` is that of the system, and the shell sets the one for `claude`.
