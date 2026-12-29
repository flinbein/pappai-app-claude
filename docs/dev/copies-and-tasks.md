# Forks, compactions, summaries and tasks

- **A fork is a copy of the file**, made with `copyTranscriptForFork` of the SDK, without a process. Turns keep their IDs; `forkSession` would give them new ones. The function is marked alpha, so `test/copies.test.mjs` must pass before the version of the SDK is changed. The part ends before the first line of the next turn, or of the running one.
- The system prompt is built anew for every process, so the instructions of a fork count from its first turn.
- **A compaction is `/compact` of the program.** Only this message goes without `client_composed`; with the field, which every other message has, the program takes the text as it is and runs no command. The program gives the compaction an ID of its own in the file, so the index keeps `state.compactions`, from its ID to ours. When there is nothing to compact the program says so and reports success; without a `compact_boundary` the turn is `failed`.
- **A summary is written by a hidden copy** in a folder of its own, which goes away afterwards. It neither waits for the running turn nor needs the lease. The request is that of the kit, the same for every agent.
- **A task** (`agent.execute`) is one turn in such a folder. A result schema makes the program call a tool with that schema; the answer is its data.
- Without a lease the program runs beside the APP, not in a sandbox of somebody else. It then has no tools of its own (`tools: []`), only the MCP connections of a task, and its `PATH` is an empty folder.
- Tasks count among the active turns, and end with the caller, the lease or the APP.
