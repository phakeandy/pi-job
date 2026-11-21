# Design notes

`--help` documents the commands. This file records only what the code cannot show: the measurements that picked each mechanism, and the alternatives that were rejected.

## Why not `&`, `nohup`, or `setsid`

They look like they work and then they do not. The pi bash tool returns when the command's pipes close, not when the process exits, so backgrounding with `&` still blocks the call for the life of the child unless stdout, stderr, and stdin are all redirected away. `nohup` and `setsid` change signal disposition and session leadership; neither detaches the file descriptors. The one combination that does work — `setsid cmd > log 2>&1 < /dev/null &` — must be spelled correctly every time, from memory, and gives back no exit code and no name to find the job later.

The audit of 9620 bash calls over 382 sessions makes the cost concrete. Calls that set a `timeout` parameter run past a minute nine times as often as calls that do not — 4.4 % against 0.5 %. The model sets `timeout` when it suspects a command is slow, and its suspicion is right far more often than the base rate. But the value is a safety margin, not an estimate: actual duration lands between 0.3 % and 6 % of the declared timeout. Of the 17 calls declaring 1200 s or more, seven were `60000` — milliseconds written into a seconds field. A parameter the model has to guess, that it guesses conservatively, and that it gets wrong in a predictable direction is not a control; it is a way of paying for slowness in advance.

Only 2.4 % of calls actually ran past a minute, and those are the ones that should not have been waited on.

## Why tmux

The job needs a name, a pty, a log, a way back in, and a lifetime independent of pi. tmux supplies all five and is already installed everywhere these agents run. The alternatives were worse in a specific way: supervisord, runit, and s6 each want a daemon and a config file and would own the process lifecycle on behalf of pi — a second supervisor beside the session manager. tmux is a program with a socket and client, so the owner of a job stays a thing the human can attach to.

This also settles lifecycle: pi exiting, `/reload`, or a crash leaves jobs running because they were never pi's children in the first place.

## Why a private socket

`tmux -L ptmux` keeps agent jobs out of the default server, which on a working machine holds the human's own sessions. Cleanup becomes exact — kill a session on this socket and nothing else is touched — and `-f /dev/null` means a user's `tmux.conf` cannot change plugin behaviour between machines. Both are per-server settings, applied when the server first starts.

## Why the CLI assembles the command

Every piece of the invocation is a place to get quoting wrong: the socket flag, `new-session -d -s`, the working directory, the log redirection, the exit-code redirect, the `timeout` wrapper, the command's own quoting inside all of it. A model writing that line from scratch fails at the same rate a model writing any nested-quoting line fails. A model passing a name and an argv list has nothing to quote.

So the CLI takes intent — `start build -- make -j8` — and emits the invocation. It prints that invocation, too: the real tmux command is the task's audit trail, and it is the thing a reader can copy into a terminal or into another machine's agent.

## Why argv and not a command string

After `--` the arguments are exec'd verbatim, so a pipeline means `sh -c '...'`, written once, visibly. The alternative — accepting a string and handing it to a shell — reintroduces the quoting layer this tool exists to remove, and puts the escaping on the caller twice, since the caller's own shell already consumed one layer.

## Why a done file

tmux's pty knows the job started. It does not know the job succeeded: the pane closes when the process exits and the exit status with it, and a session that disappears looks identical whether the build passed or the machine rebooted. So the wrapper writes `$?` to `<name>.done` before its own shell exits, and that file is the only source of truth for the outcome.

This also explains the three states. `exited` comes from the done file, `running` from `has-session`, and `gone` from a task with files but no session — a real answer, not an error, and the one a reboot produces.

## Why `wait` exists, and why it polls inside the CLI

The bash tool's complaint is a call that blocks; some work genuinely must block, and the honest way to express that is a command that says so. `ptmux wait` is that command: bounded by a deadline, returning the exit code, printing the tail.

The polling lives in the process, not in the turn. Five timer reads a second inside a waiting client cost nothing; the same cadence driven by the model costs a turn per sample, and that is exactly the pattern the audit found — 469 `capture-pane` calls, about 231k tokens of terminal text, 30 % of it blank lines, one session polled 83 times for a job that ended once. A single blocking call replaces all of it.

## Why there is no pi extension and no tool

The model already has a shell. A tool wrapper around this CLI would add a schema, a permission surface, and an install step to reach the same binary, and would hide the tmux command the design is trying to teach. As a CLI the same artifact works in pi, in a terminal, in CI, and in any other harness with a bash tool.

Discovery comes from the bundled skill, which is also where the guidance lives — next to the mechanism, loaded when it is relevant, instead of in a system prompt on every turn.

## Deliberate limits

- Output is capped at 100 MiB by `ulimit -f`, enforced by the kernel without a supervisor. A job that floods the log is killed by SIGXFSZ and reports `capped=1`, with the exit code corrupted to 141 in the process.
- Files live under `$TMPDIR/ptmux/<namespace>/` and are swept after seven days, unless the namespace still has a live session.
- Nothing wakes the agent when a task finishes. The task ends; a later `status` or `wait` finds out. Adding a watcher was rejected on the rule that a mechanism earns its place by a failure that was observed first.
- `attach` needs a terminal, so it is for the human. The agent's route to the same information is `logs`.
