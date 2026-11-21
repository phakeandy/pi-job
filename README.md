# ptmux

Detached shell commands in a private tmux server.

A command started with `ptmux` keeps running after the turn ends. It gets a name, an output file, an exit code, and a live tmux session you can attach to. Wrapping it costs one process: `ptmux` itself.

## Install

```sh
npm install -g ptmux
```

Or, without npm — this is also how a pi user gets it on the agent's `PATH`:

```sh
git clone https://github.com/phakeandy/pi-ptmux ~/src/pi-ptmux
ln -s ~/src/pi-ptmux/ptmux.mjs ~/.pi/agent/bin/ptmux
```

The bundled skill teaches a pi agent when and how to use it:

```sh
pi install npm:ptmux     # or: pi install ~/src/pi-ptmux
```

Requires Node 18+, bash, and tmux. `--timeout` additionally needs `timeout(1)` from coreutils.

## Use

```sh
ptmux start build -- make -j8     # returns immediately
ptmux status build                # build state=running elapsed=42s log=/tmp/ptmux/…
ptmux wait build                  # blocks, then prints exit code and last 40 lines
ptmux logs build -n 100
ptmux send build -- "y" Enter
ptmux attach build                # for humans at a terminal
ptmux kill build
ptmux ls
```

`ptmux --help` lists every command and exit code. `DESIGN.md` explains why each piece is shaped the way it is, including the measurements behind the choice of tmux.
