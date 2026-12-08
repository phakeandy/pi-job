---
name: job
description: Run a shell command that outlives the turn — dev server, watcher, test suite, long build, slow download — as a named job. Also covers reading, waiting on, and stopping those jobs.
---

# job

`job` starts a command in a detached tmux session on a private socket, records its exit code, and captures its output to a file. The turn ends while the command keeps running; a later turn reads the outcome.

Reach for `job` when the command outlives the turn. Reach for the plain `bash` tool otherwise.

The plain `bash` tool stops any command after 60 s unless you pass a `timeout`. If that deadline hits, the command was a `job` case: start it detached instead of raising `timeout`, unless you genuinely need to block on its answer.

## Starting

```sh
job start build -- make -j8
```

The first argument is the name you will use later; everything after `--` is exec'd verbatim, with no shell involved. Pipelines, redirections, and globs therefore need an explicit shell:

```sh
job start build -- sh -c 'make -j8 2>&1 | tail -5'
```

Options: `--cwd <dir>`, `--timeout <sec>` (kills the command with `timeout(1)`).

The output names the log file and prints the exact tmux command behind the job, so the same session can be inspected outside `job`.

## Collecting the result

**Start it and end the turn.** A finished job wakes you with a message carrying its exit code and the last 40 lines of output. Do not stay in the turn waiting for it: waiting is what the job was detached to avoid.

```sh
job start build -- make -j8
```

Then report what you started and stop. When the job settles you get a message shaped like `build finished · exit=0 · elapsed=2m14s · job logs build` followed by the tail.

If the turn needs the answer before it can continue — it usually does not — say so in one call:

```sh
job wait build
```

`wait` blocks until the exit code appears, prints the state line and the last 40 lines, and exits with the command's own exit code. Give the bash tool a `timeout` longer than `wait`'s deadline (1800 s default, raise it with `--timeout`).

Reading a settled job is what consumes its outcome: `wait`, `status`, and `logs` all leave it acknowledged, so a job you already read inside the turn does not come back later as a second, stale turn. Polling with `sleep` and `tail` gives you the answer twice — once from the tail, once as the wake you no longer needed — and pays the wait twice over.

For a job that is expected to keep running, take one cheap reading instead of blocking:

```sh
job status build    # name state=running elapsed=2m log=/tmp/pi-job/<ns>/build.log
```

`state` is `running`, `exited` (with `exit=N`), or `gone` (the session disappeared before writing a code, e.g. the machine rebooted).

## Acting on a running job

```sh
job logs build -n 100           # tail of the output file
job send build -- "ls" Enter    # type keys into the session
job kill build                  # terminate and delete the job
job ls                          # jobs in this session's namespace
```

`send` is for a job waiting on input: a REPL, a prompt, a `cat`. `kill` is permanent.

## Attaching

`job attach build` is for the human at a terminal; it moves the current tmux client to the job. From inside an agent its stdout is not a terminal, so prefer `logs`.

## Notes

- The notifier watches the current session's namespaces only, and only writes it
  can see: jobs that exit with a code. A job started with `--ns` other than
  `JOB_NS`, and a job that vanishes (`gone`, e.g. after a reboot), still need
  `status`. Outside pi — CI, cron, a subagent, `pi -p` — nothing is running to be
  notified, so there `wait` is the only way to see the outcome.
- Subagents are the mirror case: `subagent spawn` already returns a handle without blocking, but `subagent wait` blocks the turn. Wrap the wait to be woken instead: `job start sa-<handle> -- subagent wait <handle>` — the receipt carries the child's final answer.
- Jobs are namespaced per pi session (`JOB_NS`, else `PI_SESSION_ID`). `job ls --all` shows every namespace; `--ns <name>` addresses one.
- Output files are capped at 100 MiB; a job that floods the log is stopped by the kernel and reports `capped=1`.
- `job raw -- <tmux args>` passes straight through to the private server when a command is missing.
