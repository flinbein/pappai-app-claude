# Sessions between APPs

`src/transfer.mjs` turns the file of a session into a package and back. The methods and the form of a package are those of pappai-agent-kit.

- **Only the conversation leaves a file and enters one**: messages, compactions and messages that were sent into a running turn. The file also has the system prompt (`api-request-shape`, `prompt_snapshot`), and Claude Code would go on with the old instructions. The lines that are left are linked to each other again by `parentUuid`; a gap there loses everything before it.
- Messages that were taken back with a rewind stay in the file. The program follows `parentUuid` from the last line and does not see them, so a `history` goes the same way; tools that ran together hang beside it.
- Files that a person attached in a window are attachments in forms that Anthropic does not document, so they stay behind, and the export says `attachments` in `loses`.
- Thoughts are signed. They go with `claude/anthropic`. Whether another account of Anthropic takes them has not been tried.
- A summary names the file of the old session. That sentence is removed: the new session cannot read the file.
- In a `history` every call gets a new ID, and a name of another agent loses the characters that a tool name cannot have.
- A call without an answer, from a turn that was interrupted, gets `[no result]`: the service refuses a call without one.
- An import with the lease of a window does not remember it, unlike `create()`: no window has the session open yet.
- The system prompt is made for every process, so the instructions of the new session count from its first turn.
