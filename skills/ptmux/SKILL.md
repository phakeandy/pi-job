---
name: ptmux
description: Run a shell command that outlives the turn — dev server, watcher, test suite, long build, slow download — with the `ptmux` CLI. Also covers checking on and stopping those tasks.
---

# ptmux

`ptmux` starts a command in a detached tmux session on a private socket, records its exit code, and captures its output to a file. The turn ends while the command keeps running; a later turn reads the outcome.

Reach for `ptmux` when the command outlives the turn. Reach for the plain `bash` tool otherwise.

The plain `bash` tool stops any command after 60 s unless you pass a `timeout`. If that deadline hits, the command was a `ptmux` case: start it detached instead of raising `timeout`, unless you genuinely need to block on its answer.

## Starting

```sh
ptmux start build -- make -j8
```

The first argument is the name you will use later; everything after `--` is exec'd verbatim, with no shell involved. Pipelines, redirections, and globs therefore need an explicit shell:

```sh
ptmux start build -- sh -c 'make -j8 2>&1 | tail -5'
```

Options: `--cwd <dir>`, `--timeout <sec>` (kills the command with `timeout(1)`).

The output names the log file and prints the exact tmux command behind the task, so the same session can be inspected outside ptmux.

## Collecting the result

**Start it and end the turn.** A finished task wakes you with a message carrying its
exit code and the last 40 lines of output. Do not stay in the turn waiting for it:
waiting is what the task was detached to avoid.

```sh
ptmux start build -- make -j8
```

Then report what you started and stop. When the task settles you get a message
shaped like `build finished · exit=0 · elapsed=2m14s · log=...` followed by the tail.

If the turn needs the answer before it can continue — it usually does not — use
`wait`, which blocks until the exit code appears:

```sh
ptmux wait build
```

`wait` prints the state line and the last 40 lines, and exits with the command's
own exit code. Give the bash tool a `timeout` longer than `wait`'s deadline
(1800 s default, raise it with `--timeout`). A task consumed this way is not
announced again.

For work that is expected to keep running, take one cheap reading instead of blocking:

```sh
ptmux status build    # name state=running elapsed=2m log=/tmp/ptmux/<ns>/build.log
```

`state` is `running`, `exited` (with `exit=N`), or `gone` (the session disappeared before writing a code, e.g. the machine rebooted).

## Acting on a running task

```sh
ptmux logs build -n 100       # tail of the output file
ptmux send build -- "ls" Enter  # type keys into the session
ptmux kill build                # terminate and delete the task
ptmux ls                        # tasks in this session's namespace
```

`send` is for a task waiting on input: a REPL, a prompt, a `cat`. `kill` is permanent.

## Attaching

`ptmux attach build` is for the human at a terminal; it moves the current tmux client to the task. From inside an agent its stdout is not a terminal, so prefer `logs`.

## Notes

- The notifier watches the current session's namespace only, and only writes it
  can see: tasks that exit with a code. A task started with `--ns` other than
  `PTMUX_NS`, and a task that vanishes (`gone`, e.g. after a reboot), still need
  `status`. Outside pi — CI, cron, a subagent, `pi -p` — nothing is running to be
  notified, so there `wait` is the only way to see the outcome.
- Tasks are namespaced per pi session (`PTMUX_NS`, else `PI_SESSION_ID`). `ptmux ls --all` shows every namespace; `--ns <name>` addresses one.
- Output files are capped at 100 MiB; a task that floods the log is stopped by the kernel and reports `capped=1`.
- `ptmux raw -- <tmux args>` passes straight through to the private server when a command is missing.
