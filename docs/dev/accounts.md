# Several accounts

`Accounts` and `Gate` of `pappai-agent-kit/accounts` do the work; `src/backend.mjs` gives them the folders.

- **A folder for each sign-in.** Claude Code gets the folder with `.credentials.json` as `CLAUDE_SECURESTORAGE_CONFIG_DIR`, apart from the folder of the session, so a switch moves no files: the next process starts with another folder. The first account stays in `HOME/.pappai-claude/APP/claude`, where the only one was before; the others are in `logins/ID`. `accounts.json` holds the choice and the last known names, no secrets.
- **A process keeps its account.** The ID is a part of what a process was made with, so an idle one of the former account is replaced at the next turn. An expired sign-in is reported for the account of that process, not for the one in use.
- **New turns wait before the queue of their session.** Waiting inside it would also hold `delete` and messages to a running turn. The gate is asked again when the message has its turn in the queue.
- **The wait ends after four minutes**, less than the time limit of a call. It also ends a deadlock: an agent that starts a turn in this APP from its own turn waits for a switch that waits for it.
- **A switch survives a restart.** `next` in `accounts.json` is made at the start, when no turn runs.
- **No automatic choice.** Neither a sign-out nor used-up limits select another account.
