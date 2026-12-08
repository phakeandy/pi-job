# job

Detached shell commands in a private tmux server.

A command started with `job` keeps running after the turn ends. It gets a name, an output file, an exit code, and a live tmux session you can attach to. Wrapping it costs one process: `job` itself.

## Install

```sh
npm install -g pi-job
```

Or, without npm — this is also how a pi user gets it on the agent's `PATH`:

```sh
git clone https://github.com/phakeandy/pi-job ~/src/pi-job
ln -s ~/src/pi-job/job.mjs ~/.local/bin/job
```

The bundled skill teaches a pi agent when and how to use it:

```sh
pi install git:github.com/phakeandy/pi-job
```

Requires Node 18+, bash, and tmux. `--timeout` additionally needs `timeout(1)` from coreutils.

## Use

```sh
job start build -- make -j8     # returns immediately
job status build                # build state=running elapsed=42s log=/tmp/pi-job/…
job wait build                  # blocks, then prints exit code and last 40 lines
job logs build -n 100
job send build -- "y" Enter
job attach build                # for humans at a terminal
job kill build
job ls                          # alias: job list
```

`job --help` lists every command and exit code. `DESIGN.md` explains why each piece is shaped the way it is, including the measurements behind the choice of tmux.

Reading a settled job consumes its outcome: `wait`, `status`, and `logs` all acknowledge it, so a job the model already read inside its turn is not announced again later.

## Deadlines on the plain `bash` tool

The bundled extension `extensions/bash-guard.ts` gives every bash call the model did not bound itself a 60 s deadline. Pi's own bash tool has no default timeout, so a command that never returns blocks the turn with nothing to stop it; `job` is the right answer, but only a model that already knows the command is slow reaches for it. The deadline is what puts the choice in front of the model at the moment it matters: the command is killed, and its timeout message names both ways out — `job start` to detach, or an explicit `timeout` to keep blocking.

```sh
JOB_BASH_TIMEOUT=60   # seconds; 0 disables the guard, empty means the default
```

An explicit `timeout` from the model is never rewritten: it is a statement of intent, and the schema already caps it. Progress is discarded on the kill — a command that needed 61 s loses its 60 s of work — and that is the trade: a lost minute is cheaper than a turn stuck on a `tail -f`, and the message tells the model how to not lose it twice.

## Checks

```sh
npm test          # node --test test/*.test.mjs
```

The suite covers what breaks silently — namespace derivation, the exit codes, and whether reading a settled job consumes it. It asserts behaviour, not wording: messages and output formats change far more often than the contract. A pre-commit hook runs it: `git config core.hooksPath .githooks`.
