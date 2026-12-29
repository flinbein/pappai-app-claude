# The history of a session

`agent.session.history` and `agent.session.turn.get` read the file in which Claude Code keeps a session, `sessions/ID/projects/*/ID.jsonl`. No process starts. The SDK has a reader too, but after a compaction it no longer gives what came before.

- The file only grows, so a cursor is a place in it, between two lines. A half-written last line is not read.
- Most lines are records of the program for itself. `src/transcript.mjs` skips them without parsing and says what the others mean.
- **A turn has the ID of its first message.** Messages that were waiting together become one line with the ID of the last of them; the others are in `mergedSendUuids`.
- A message that joined a running turn is an attachment `queued_command`, not a line of the user.
- **A tool stands where its result is.** A follower that asks from its last cursor thus gets every tool when it ends. Tools that still run follow the last page.
- A tool that was cut off together with the process has no result and is not shown. Its turn is `interrupted` or `failed`.
- An error of the model is an assistant line with `isApiErrorMessage`. A turn without any end was interrupted, or, when the index says so, cut.
- A compaction that was asked for is a turn; its ID is in [state.compactions](copies-and-tasks.md).
- Shown are messages, names of tools, changed files and compactions; not thoughts, commands, outputs, summaries or what a subagent said.
- Messages that a person took back in the terminal with a rewind stay in the history.

The format is not documented by Anthropic. `test/read.test.mjs` compares the history of the real program with the events of its turns; run it after every update of the SDK. Timings are in [timing.md](timing.md).
