# Timings

Measured on 2026-12-29 by `SHARDS=1 sh test/linux/run.sh PAPPAI_SOURCE timing`: Claude Code 2.1.358, Docker on a desktop computer, a stand-in for the model, folders in memory. The sessions were filled with made-up turns, tool outputs and compactions. All numbers are milliseconds, median / p95.

## Reads

20 calls each. The base is `agent.config.get`, a method that reads nothing: the price of a call in pappai.

| Method | 1 MiB | 10 MiB | 50 MiB | 50 MiB, during another turn | 50 MiB, after a restart |
|---|---:|---:|---:|---:|---:|
| agent.config.get (base) | 5.2 / 8.3 | | | 4.4 / 8.2 | 4.2 / 5.7 |
| session.list | 5.4 / 9.2 | | | 5.0 / 7.1 | 4.5 / 6.8 |
| session.get | 4.9 / 8.1 | 4.5 / 6.8 | 4.4 / 11.9 | 4.4 / 6.7 | 4.3 / 13.3 |
| history, end | 13.4 / 17.2 | 10.9 / 14.2 | 11.1 / 16.5 | 11.1 / 23.6 | 10.3 / 12.7 |
| history, next page | 12.0 / 14.0 | 11.3 / 14.4 | 11.6 / 13.5 | 12.0 / 13.4 | 11.0 / 13.9 |
| history, start | 10.9 / 15.9 | 10.6 / 13.8 | 10.4 / 14.1 | 10.7 / 12.0 | 9.9 / 12.7 |
| turn.get, newest | 9.9 / 18.0 | 10.0 / 14.9 | 9.8 / 23.3 | 9.6 / 15.8 | 9.6 / 21.6 |
| turn.get, oldest | 11.3 / 15.8 | 16.0 / 30.2 | 36.2 / 74.5 | 36.5 / 44.3 | 35.1 / 44.1 |

No process of Claude Code runs for a read. Only the search for an old turn depends on the size of the session.

## Writes

5 calls each. `send` answers when the message is handed over; the first one also starts the sandbox of the session.

| Method | Time |
|---|---:|
| session.create | 17.2 / 27.2 |
| session.send, first | 102.6 / 120.5 |
| session.send, next | 9.9 / 12.1 |
| session.delete | 11.9 / 23.6 |

The first `run` after a restart, with the start of Claude Code and an instant answer of the model, once: 1992.5 for 1 MiB, 1976.5 for 10 MiB, 2011.5 for 50 MiB.

## Limits

The test fails when the median of a read is over the base + 100 ms, or `create` or `send` takes over a second.
