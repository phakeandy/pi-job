# Design notes

`--help` documents the commands. This file records only what the code cannot show: the measurements that picked each mechanism, and the alternatives that were rejected.

## Why not `&`, `nohup`, or `setsid`

They look like they work and then they do not. The pi bash tool returns when the command's pipes close, not when the process exits, so backgrounding with `&` still blocks the call for the life of the child unless stdout, stderr, and stdin are all redirected away. `nohup` and `setsid` change signal disposition and session leadership; neither detaches the file descriptors. The one combination that does work — `setsid cmd > log 2>&1 < /dev/null &` — must be spelled correctly every time, from memory, and gives back no exit code and no name to find the job later.

The audit of 9620 bash calls over 382 sessions makes the cost concrete. Calls that set a `timeout` parameter run past a minute nine times as often as calls that do not — 4.4 % against 0.5 %. The model sets `timeout` when it suspects a command is slow, and its suspicion is right far more often than the base rate. But the value is a safety margin, not an estimate: actual duration lands between 0.3 % and 6 % of the declared timeout. Of the 17 calls declaring 1200 s or more, seven were `60000` — milliseconds written into a seconds field. A parameter the model has to guess, that it guesses conservatively, and that it gets wrong in a predictable direction is not a control; it is a way of paying for slowness in advance.

Only 2.4 % of calls actually ran past a minute, and those are the ones that should not have been waited on.

## Why `job`

The binary name is the token the model writes into a command line dozens of times a session, so it is a leading word before it is a program: what it activates decides what the command is used for. `ptmux` named the implementation (tmux) and activated "attach and look at a pane" — visible in the transcripts, where the model polled its own tasks with `sleep 25; ptmux wait`, and peeked at subagents with `tmux capture-pane -p -t pi-subagent-…` instead of waiting for the answer to be delivered. `job` names the thing itself: a unit of work that reports back when it settles.

Rejected by the same test: `wait` names the blocking fallback, which is the branch to use least, and collides with the shell builtin; `bg` activates `&`, the one way of backgrounding that loses the exit code and the wake; `detach`, `nohup`, `task`, and `run` are either verbs that read as a synonym for "just run it", an existing binary, or a word already overloaded by plan items and subagents.

## Why tmux

The job needs a name, a pty, a log, a way back in, and a lifetime independent of pi. tmux supplies all five and is already installed everywhere these agents run. The alternatives were worse in a specific way: supervisord, runit, and s6 each want a daemon and a config file and would own the process lifecycle on behalf of pi — a second supervisor beside the session manager. tmux is a program with a socket and client, so the owner of a job stays a thing the human can attach to.

This also settles lifecycle: pi exiting, `/reload`, or a crash leaves jobs running because they were never pi's children in the first place.

## Why a private socket

`tmux -L pi-job` keeps agent jobs out of the default server, which on a working machine holds the human's own sessions. Cleanup becomes exact — kill a session on this socket and nothing else is touched — and `-f /dev/null` means a user's `tmux.conf` cannot change plugin behaviour between machines. Both are per-server settings, applied when the server first starts.

## Why the CLI assembles the command

Every piece of the invocation is a place to get quoting wrong: the socket flag, `new-session -d -s`, the working directory, the log redirection, the exit-code redirect, the `timeout` wrapper, the command's own quoting inside all of it. A model writing that line from scratch fails at the same rate a model writing any nested-quoting line fails. A model passing a name and an argv list has nothing to quote.

So the CLI takes intent — `start build -- make -j8` — and emits the invocation. It prints that invocation, too: the real tmux command is the task's audit trail, and it is the thing a reader can copy into a terminal or into another machine's agent.

## Why argv and not a command string

After `--` the arguments are exec'd verbatim, so a pipeline means `sh -c '...'`, written once, visibly. The alternative — accepting a string and handing it to a shell — reintroduces the quoting layer this tool exists to remove, and puts the escaping on the caller twice, since the caller's own shell already consumed one layer.

## Why a done file

tmux's pty knows the job started. It does not know the job succeeded: the pane closes when the process exits and the exit status with it, and a session that disappears looks identical whether the build passed or the machine rebooted. So the wrapper writes `$?` to `<name>.done` before its own shell exits, and that file is the only source of truth for the outcome.

This also explains the three states. `exited` comes from the done file, `running` from `has-session`, and `gone` from a task with files but no session — a real answer, not an error, and the one a reboot produces.

## Why `wait` exists, and why it polls inside the CLI

The bash tool's complaint is a call that blocks; some work genuinely must block, and the honest way to express that is a command that says so. `job wait` is that command: bounded by a deadline, returning the exit code, printing the tail.

The polling lives in the process, not in the turn. Five timer reads a second inside a waiting client cost nothing; the same cadence driven by the model costs a turn per sample, and that is exactly the pattern the audit found — 469 `capture-pane` calls, about 231k tokens of terminal text, 30 % of it blank lines, one session polled 83 times for a job that ended once. A single blocking call replaces all of it.

## Why the model gets a CLI and not a tool

The model already has a shell. A tool wrapper around this CLI would add a schema, a permission surface, and an install step to reach the same binary, and would hide the tmux command the design is trying to teach. As a CLI the same artifact works in pi, in a terminal, in CI, and in any other harness with a bash tool.

Discovery comes from the bundled skill, which is also where the guidance lives — next to the mechanism, loaded when it is relevant, instead of in a system prompt on every turn.

## Why the extension only notifies

The first version had no extension at all, on the rule that a mechanism earns its place by a failure that was observed first. The failure was then observed, and it was not the one expected: `start` followed by `status` is not a workflow a model performs. Faced with a task it wants the outcome of, it calls `wait`, which recreates exactly the blocking call the tool was built to remove — and when it does not call `wait`, the turn ends and nothing ever tells it the task finished. Detaching the process was never the hard part; detaching the *outcome* was.

So the extension exists for one reason: `pi.sendMessage(..., { deliverAs: "followUp", triggerTurn: true })` wakes an idle session. A CLI cannot do that. A process with no handle into pi can write files; only code running inside pi can start a turn.

Everything else stays in the CLI, deliberately. The extension reads `<name>.done` and `<name>.log` — the same two files `status` reads — and owns no state of its own. It cannot start, stop, or classify a task. The rule the extension is allowed to break is "no code inside pi"; the rule it does not break is "one source of truth for the outcome".

Two guards, because a self-wake is the cheapest infinite loop available:

- A task is claimed in a `name -> done mtime` map *before* the message is sent, so a throw cannot replay it.
- `session_start` seeds that map from the `.done` files already on disk. Without it, `/resume` would announce every task the session ever ran.
- Any settling read writes `<name>.ack` — `wait`, `status`, and `logs` all do — and the notifier stays quiet for a task acked after its `.done`. A consumer must not also get a turn about it. Acking only in `wait` was the earlier rule, and it was wrong in a way the transcripts show: a model that read the log with `status` or `logs` never acked, so the notifier replayed work it had already finished. Twenty-nine finished tasks came back as twenty-nine turns of "stale receipt, no action".

## Why a deadline and a hint, not a promotion

The remaining hole was the model that never reaches for `job` at all: it runs the command in the plain bash tool, the turn blocks, and nothing bounds it — pi's bash tool has no default timeout. The alternative that closes it in one step is promotion: run every command under `job`, wait 30 s in the foreground, and hand back a job name instead of an answer. That is what `@richardgill/pi-tmux-bash` and `dsh-tool-bash` do (`promoteOnTimeout`, default 120 s), and it is the stronger mechanism — the choice is removed rather than taught.

It is also a different tool. Every call would pay tmux plus `job` startup, the model would get a background job id for work it wanted the answer to, and the result shape would have to keep matching the built-in bash tool across pi releases — a divergence the tool exists to avoid. Keeping the built-in bash tool and giving it a deadline pays a fraction of that: the call semantics stay pi's, and the only thing added is a bound.

What makes the bound enough is where the message lands. A skill is documentation read before the command; this message is read at the failure, in the turn that caused it, quoting both ways out — `job start` to detach and an explicit `timeout` to keep blocking. That is the same lever the audit pointed at: the model's suspicion that a command is slow is right far more often than the base rate, so it needs a signal at the moment of the guess, not a rule to remember.

The deadline is 60 s, not the 120 s dsh defaults to. Only 2.4 % of calls in the audit ran past a minute, so 60 s is already past the tail of the distribution; the minute a killed command loses is the price of the bound, and it is paid only by a call that was going to block anyway.

## Deliberate limits

- Output is capped at 100 MiB by `ulimit -f`, enforced by the kernel without a supervisor. A job that floods the log is killed by SIGXFSZ and reports `capped=1`, with the exit code corrupted to 141 in the process.
- Files live under `$TMPDIR/pi-job/<namespace>/` and are swept after seven days, unless the namespace still has a live session.
- A task that exits is announced. A task that vanishes (`gone`, e.g. after a reboot) is not: there is no exit code to read, and inventing one would make the two states indistinguishable. `status` still reports it.
- Only tasks in this session's namespaces are announced, and the notifier watches both derivations of the session id: the last eight characters (the random tail) and the first eight (the UUIDv7 timestamp). One install once had the CLI and the loaded extension disagree about which one was current, and every task in the other namespace was announced late and in a burst. A task started with an explicit `--ns` other than `JOB_NS` stays invisible either way.
- Outside a live pi process there is nobody to notify: `pi -p`, CI, cron, and subagents still need `wait`.
- `attach` needs a terminal, so it is for the human. The agent's route to the same information is `logs`.
