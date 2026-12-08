#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import {
	closeSync,
	existsSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	readSync,
	rmSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const SOCKET = "pi-job";
const ROOT = join(tmpdir(), "pi-job");
const CAP = 100 * 1024 * 1024;
const CAP_BLOCKS = 102400;
const SWEEP_MS = 7 * 24 * 60 * 60 * 1000;
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/;
const NS_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,15}$/;

const USAGE = `usage:
  job start <name> [--cwd <dir>] [--timeout <sec>] -- <cmd> [args...]
  job status <name>
  job logs <name> [-n <lines>]
  job wait <name> [--timeout <sec>] [-n <lines>]
  job send <name> -- <keys...>
  job attach <name>
  job kill <name>
  job ls [--all]
  job raw -- <tmux args...>

environment:
  JOB_NS       namespace (default: last 8 chars of PI_SESSION_ID, else parent pid)

exit codes:
  0 done   2 usage  3 vanished  4 wait timed out   other: the command's own exit code`;

function die(message, code = 2) {
	console.error(`job: ${message}`);
	process.exit(code);
}

function tmux(args, options = {}) {
	return spawnSync("tmux", ["-L", SOCKET, "-f", "/dev/null", ...args], {
		encoding: "utf8",
		...options,
	});
}

function quote(word) {
	return `'${String(word).replaceAll("'", `'\\''`)}'`;
}

function shellJoin(args) {
	return args.map(quote).join(" ");
}

function takeFlag(argv, name) {
	const index = argv.indexOf(name);
	if (index === -1) return undefined;
	if (index + 1 >= argv.length) die(`${name} needs a value`);
	const value = argv[index + 1];
	argv.splice(index, 2);
	return value;
}

function takeBool(argv, name) {
	const index = argv.indexOf(name);
	if (index === -1) return false;
	argv.splice(index, 1);
	return true;
}

function splitAt(argv) {
	const index = argv.indexOf("--");
	if (index === -1) return [argv, null];
	return [argv.slice(0, index), argv.slice(index + 1)];
}

function intFlag(argv, name, fallback) {
	const raw = takeFlag(argv, name);
	if (raw === undefined) return fallback;
	const value = Number(raw);
	if (!Number.isFinite(value) || value <= 0) die(`${name} must be a positive number`);
	return value;
}

function namespace(argv) {
	const explicit = takeFlag(argv, "--ns") ?? process.env.JOB_NS;
	const derived =
		explicit || (process.env.PI_SESSION_ID ?? "").slice(-8) || `p${process.ppid}`;
	if (!NS_RE.test(derived)) die(`bad namespace: ${derived}`);
	return derived;
}

function taskName(argv) {
	const name = argv.shift();
	if (!name) die("missing <name>");
	if (!NAME_RE.test(name)) die(`bad name: ${name}`);
	return name;
}

function paths(ns, name) {
	const dir = join(ROOT, ns);
	return {
		dir,
		session: `${ns}-${name}`,
		script: join(dir, `${name}.sh`),
		log: join(dir, `${name}.log`),
		done: join(dir, `${name}.done`),
		ack: join(dir, `${name}.ack`),
		started: join(dir, `${name}.started`),
	};
}

function sessions() {
	const result = tmux(["list-sessions", "-F", "#{session_name}"]);
	if (result.status !== 0) return new Set();
	return new Set(result.stdout.split("\n").filter(Boolean));
}

function readDone(file) {
	let raw;
	try {
		raw = readFileSync(file, "utf8").trim();
	} catch {
		return undefined;
	}
	if (raw === "") return undefined;
	const code = Number(raw);
	return Number.isInteger(code) ? code : undefined;
}

function sizeOf(file) {
	try {
		return statSync(file).size;
	} catch {
		return 0;
	}
}

function startedAt(file) {
	try {
		return Number(readFileSync(file, "utf8").trim()) || 0;
	} catch {
		return 0;
	}
}

function since(ms) {
	const seconds = Math.max(0, Math.round(ms / 1000));
	if (seconds < 60) return `${seconds}s`;
	if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
	if (seconds < 86400) return `${Math.floor(seconds / 3600)}h`;
	return `${Math.floor(seconds / 86400)}d`;
}

function exitedInfo(p, code) {
	const bytes = sizeOf(p.log);
	let ended;
	try {
		ended = statSync(p.done).mtimeMs;
	} catch {
		ended = Date.now();
	}
	return { state: "exited", exit: code, bytes, ended, capped: bytes >= CAP, path: p };
}

function describe(ns, name) {
	const p = paths(ns, name);
	const code = readDone(p.done);
	if (code !== undefined) return exitedInfo(p, code);
	if (sessions().has(p.session)) return { state: "running", path: p };
	// The wrapper writes .done immediately before its pane exits, so a session
	// that is already gone must have left an exit code. Re-read after the
	// session check: the first read can land between tee closing the log and
	// bash writing .done, and a fast task would otherwise be called `gone`.
	const late = readDone(p.done);
	if (late !== undefined) return exitedInfo(p, late);
	if (existsSync(p.log)) return { state: "gone", path: p };
	return undefined;
}

function line(info, name) {
	const p = info.path;
	const parts = [name, `state=${info.state}`];
	if (info.exit !== undefined) parts.push(`exit=${info.exit}`);
	const started = startedAt(p.started);
	const until = info.ended ?? Date.now();
	if (started) parts.push(`elapsed=${since(until - started)}`);
	if (info.bytes !== undefined) parts.push(`bytes=${info.bytes}`);
	if (info.capped) parts.push("capped=1");
	parts.push(`log=${p.log}`);
	return parts.join(" ");
}

function tail(file, lines) {
	const size = sizeOf(file);
	if (!size) return "";
	const budget = Math.min(size, 256 * 1024);
	const buffer = Buffer.alloc(budget);
	let handle;
	try {
		handle = openSync(file, "r");
		readSync(handle, buffer, 0, budget, size - budget);
	} catch {
		return "";
	} finally {
		if (handle !== undefined) closeSync(handle);
	}
	const rows = buffer.toString("utf8").split("\n");
	if (size > budget) rows.shift();
	// A normal log ends with a newline, which splits into a trailing empty row.
	// Drop it, or `-n 5` would return four lines.
	if (rows.at(-1) === "") rows.pop();
	return rows.slice(-lines).join("\n").trimEnd();
}

function namespaces() {
	if (!existsSync(ROOT)) return [];
	return readdirSync(ROOT).filter((entry) => {
		try {
			return statSync(join(ROOT, entry)).isDirectory();
		} catch {
			return false;
		}
	});
}

function taskNames(ns) {
	const names = new Set();
	const prefix = `${ns}-`;
	for (const session of sessions()) {
		if (session.startsWith(prefix)) names.add(session.slice(prefix.length));
	}
	const dir = join(ROOT, ns);
	if (existsSync(dir)) {
		for (const entry of readdirSync(dir)) {
			if (entry.endsWith(".done")) names.add(entry.slice(0, -5));
		}
	}
	return [...names].sort();
}

function sweep() {
	const now = Date.now();
	const live = sessions();
	for (const ns of namespaces()) {
		const dir = join(ROOT, ns);
		if (now - statSync(dir).mtimeMs < SWEEP_MS) continue;
		if ([...live].some((session) => session.startsWith(`${ns}-`))) continue;
		rmSync(dir, { recursive: true, force: true });
	}
}

function buildScript(p, command, cwd, timeout) {
	const prefix = timeout ? `timeout ${timeout} ` : "";
	return [
		"#!/usr/bin/env bash",
		`ulimit -f ${CAP_BLOCKS} 2>/dev/null`,
		`cd -- ${quote(cwd)} || exit 1`,
		`${prefix}${shellJoin(command)} 2>&1 | tee -- ${quote(p.log)}`,
		`echo "\${PIPESTATUS[0]}" > ${quote(p.done)}`,
		"",
	].join("\n");
}

function cmdStart(argv) {
	const [head, command] = splitAt(argv);
	const ns = namespace(head);
	const cwd = resolve(takeFlag(head, "--cwd") ?? process.cwd());
	const timeout = intFlag(head, "--timeout", 0);
	const name = taskName(head);
	if (head.length) die(`unexpected argument: ${head[0]}`);
	if (!command || command.length === 0) die("missing command after --");
	const p = paths(ns, name);
	if (sessions().has(p.session)) die(`${name} is already running; kill it first`);
	if (!existsSync(cwd)) die(`no such directory: ${cwd}`);
	mkdirSync(p.dir, { recursive: true });
	for (const file of [p.log, p.done, p.ack]) if (existsSync(file)) unlinkSync(file);
	writeFileSync(p.script, buildScript(p, command, cwd, timeout), { mode: 0o755 });
	writeFileSync(p.started, String(Date.now()));
	const args = ["new-session", "-d", "-s", p.session, "-c", cwd, "bash", p.script];
	const result = tmux(args);
	if (result.status !== 0) {
		rmSync(p.script, { force: true });
		rmSync(p.started, { force: true });
		die(
			result.error
				? `cannot run tmux: ${result.error.message}`
				: result.stderr?.trim() || "tmux new-session failed",
		);
	}
	const info = describe(ns, name) ?? { state: "running", path: p };
	console.log(line(info, name));
	console.log(`tmux -L ${SOCKET} -f /dev/null ${args.join(" ")}`);
	sweep();
	return 0;
}

// Reading a settled task IS consuming its outcome, whichever verb did the
// reading. Without this only `wait` silenced the notifier, so a model that read
// the log with `status`/`logs` got the same task announced back as a new turn.
function acknowledge(info) {
	if (info.state !== "exited") return;
	writeFileSync(info.path.ack, String(Date.now()));
}

function cmdStatus(argv) {
	const ns = namespace(argv);
	const name = taskName(argv);
	const info = describe(ns, name);
	if (!info) die(`no such task: ${name}`, 3);
	console.log(line(info, name));
	acknowledge(info);
	return 0;
}

function cmdLogs(argv) {
	const ns = namespace(argv);
	const lines = intFlag(argv, "-n", 40);
	const name = taskName(argv);
	const info = describe(ns, name);
	if (!info) die(`no such task: ${name}`, 3);
	console.log(line(info, name));
	const body = tail(info.path.log, Math.min(lines, 200));
	if (body) console.log(body);
	acknowledge(info);
	return 0;
}

function sleep(ms) {
	return new Promise((done) => setTimeout(done, ms));
}

async function cmdWait(argv) {
	const ns = namespace(argv);
	const lines = intFlag(argv, "-n", 40);
	const deadline = Date.now() + intFlag(argv, "--timeout", 1800) * 1000;
	const name = taskName(argv);
	let vanished = 0;
	while (Date.now() < deadline) {
		const info = describe(ns, name);
		if (!info) die(`no such task: ${name}`, 3);
		if (info.state === "exited") {
			console.log(line(info, name));
			const body = tail(info.path.log, Math.min(lines, 200));
			if (body) console.log(body);
			// The caller has the outcome; do not let the notifier repeat it.
			acknowledge(info);
			return info.exit;
		}
		vanished = info.state === "gone" ? vanished + 1 : 0;
		if (vanished > 3) {
			console.log(line(info, name));
			console.error(`job: ${name} vanished without writing an exit code`);
			return 3;
		}
		await sleep(200);
	}
	const info = describe(ns, name);
	if (info) console.log(line(info, name));
	console.error(`job: ${name} still running`);
	return 4;
}

function cmdSend(argv) {
	const [head, keys] = splitAt(argv);
	const ns = namespace(head);
	const name = taskName(head);
	if (!keys || keys.length === 0) die("missing keys after --");
	const p = paths(ns, name);
	if (!sessions().has(p.session)) die(`${name} is not running`, 3);
	const result = tmux(["send-keys", "-t", p.session, "--", ...keys], { stdio: "inherit" });
	return result.status ?? 2;
}

function cmdAttach(argv) {
	const ns = namespace(argv);
	const name = taskName(argv);
	const info = describe(ns, name);
	if (!info) die(`no such task: ${name}`, 3);
	if (info.state !== "running") die(`${name} is ${info.state}; use: job logs ${name}`, 3);
	const verb = process.env.TMUX ? "switch-client" : "attach-session";
	const result = spawnSync(
		"tmux",
		["-L", SOCKET, "-f", "/dev/null", verb, "-t", info.path.session],
		{ stdio: "inherit" },
	);
	return result.status ?? 2;
}

function cmdKill(argv) {
	const ns = namespace(argv);
	const name = taskName(argv);
	const p = paths(ns, name);
	const running = sessions().has(p.session);
	const existed = running || existsSync(p.log);
	if (running) tmux(["kill-session", "-t", p.session]);
	for (const file of [p.script, p.log, p.done, p.ack, p.started])
		rmSync(file, { force: true });
	if (!existed) die(`no such task: ${name}`, 3);
	console.log(`${name} killed`);
	return 0;
}

function cmdList(argv) {
	const ns = namespace(argv);
	const all = takeBool(argv, "--all");
	if (argv.length) die(`unexpected argument: ${argv[0]}`);
	sweep();
	const scopes = all ? namespaces() : [ns];
	let printed = 0;
	for (const scope of scopes) {
		for (const name of taskNames(scope)) {
			const info = describe(scope, name);
			const label = all ? `${scope}/${name}` : name;
			console.log(info ? line(info, label) : `${label} state=unknown`);
			printed += 1;
		}
	}
	if (printed === 0) console.log(all ? "no tasks" : `no tasks in namespace ${ns}`);
	return 0;
}

function cmdRaw(argv) {
	const [, args] = splitAt(argv);
	if (!args || args.length === 0) die("missing tmux arguments after --");
	const result = spawnSync("tmux", ["-L", SOCKET, "-f", "/dev/null", ...args], {
		stdio: "inherit",
	});
	return result.status ?? 2;
}

const COMMANDS = {
	start: cmdStart,
	status: cmdStatus,
	logs: cmdLogs,
	wait: cmdWait,
	send: cmdSend,
	attach: cmdAttach,
	kill: cmdKill,
	ls: cmdList,
	list: cmdList,
	raw: cmdRaw,
};

const [verb, ...rest] = process.argv.slice(2);
if (!verb || verb === "-h" || verb === "--help" || verb === "help") {
	console.log(USAGE);
	process.exit(0);
}
const command = COMMANDS[verb];
if (!command) die(`unknown command: ${verb}\n\n${USAGE}`);
process.exit(await command(rest));
