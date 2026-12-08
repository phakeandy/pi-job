/**
 * ptmux notify
 *
 * Watches the ptmux namespace of this session and, when a task writes its exit
 * code, injects the outcome as a message that triggers a turn. That makes
 * `ptmux start` asynchronous end to end: the model starts the task, ends its
 * turn, and is woken when the task settles.
 *
 * The CLI stays the only source of truth: this file reads the same `<name>.done`
 * and `<name>.log` that `ptmux status` reads, and writes nothing except `seen`
 * bookkeeping. It never starts, stops, or interprets a task.
 *
 * `ptmux wait` writes `<name>.ack`, so a task the model already consumed in the
 * turn it started it does not come back as a second, duplicate turn.
 */

import {
	existsSync,
	openSync,
	closeSync,
	readdirSync,
	readFileSync,
	readSync,
	statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const ROOT = join(tmpdir(), "ptmux");
const POLL_MS = 1000;
const TAIL_LINES = 40;
const CAP = 100 * 1024 * 1024;

function readDone(file: string): number | undefined {
	try {
		const raw = readFileSync(file, "utf8").trim();
		if (raw === "") return undefined;
		const code = Number(raw);
		return Number.isInteger(code) ? code : undefined;
	} catch {
		return undefined;
	}
}

function mtime(file: string): number {
	try {
		return statSync(file).mtimeMs;
	} catch {
		return 0;
	}
}

function sizeOf(file: string): number {
	try {
		return statSync(file).size;
	} catch {
		return 0;
	}
}

function startedAt(file: string): number {
	try {
		return Number(readFileSync(file, "utf8").trim()) || 0;
	} catch {
		return 0;
	}
}

function since(ms: number): string {
	const seconds = Math.max(0, Math.round(ms / 1000));
	if (seconds < 60) return `${seconds}s`;
	if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
	if (seconds < 86400) return `${Math.floor(seconds / 3600)}h`;
	return `${Math.floor(seconds / 86400)}d`;
}

function tail(file: string, lines: number): string {
	const size = sizeOf(file);
	if (!size) return "";
	const budget = Math.min(size, 256 * 1024);
	const buffer = Buffer.alloc(budget);
	let handle: number | undefined;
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
	// Drop it, or TAIL_LINES would return one line too few.
	if (rows.at(-1) === "") rows.pop();
	return rows.slice(-lines).join("\n").trimEnd();
}

/**
 * Mirrors the CLI's derivation in `namespace()`: PTMUX_NS, else the last eight
 * characters of the session id — the random tail. The session id is a UUIDv7, so
 * its leading hex is a millisecond timestamp and sessions started within the same
 * ~65 s would share a first-eight prefix. A per-call `--ns` cannot be mirrored, so
 * a task started with an explicit `--ns` other than PTMUX_NS is not announced.
 */
function deriveNs(env: NodeJS.ProcessEnv, sessionId: string): string {
	const explicit = env.PTMUX_NS;
	if (explicit) return explicit;
	return sessionId.slice(-8);
}

export default function (pi: ExtensionAPI) {
	let timer: ReturnType<typeof setInterval> | undefined;
	// name -> done mtime already handled (announced, acked, or pre-existing).
	let handled = new Map<string, number>();

	const poll = (dir: string) => {
		let entries: string[];
		try {
			entries = readdirSync(dir);
		} catch {
			return;
		}
		for (const entry of entries) {
			if (!entry.endsWith(".done")) continue;
			const name = entry.slice(0, -5);
			const done = join(dir, entry);
			const ended = mtime(done);
			if (!ended) continue;
			if (handled.get(name) === ended) continue;

			const code = readDone(done);
			if (code === undefined) continue; // still being written

			// `ptmux wait` consumed this outcome already; stay quiet.
			if (mtime(join(dir, `${name}.ack`)) >= ended) {
				handled.set(name, ended);
				continue;
			}

			// Claim it before sending: a throwing send must not loop. It must not
			// take the poller down either, hence the catch around the send.
			handled.set(name, ended);

			const log = join(dir, `${name}.log`);
			const bytes = sizeOf(log);
			const started = startedAt(join(dir, `${name}.started`));
			const parts = [`${name} finished`, `exit=${code}`];
			if (started) parts.push(`elapsed=${since(ended - started)}`);
			if (bytes >= CAP) parts.push("capped=1");
			parts.push(`log=${log}`);
			const body = tail(log, TAIL_LINES);

			try {
				pi.sendMessage(
					{
						customType: "ptmux",
						content: [parts.join(" · "), body && "---", body]
							.filter(Boolean)
							.join("\n"),
						display: true,
						details: { name, exit: code, log },
					},
					{ deliverAs: "followUp", triggerTurn: true },
				);
			} catch {
				// Already claimed above; the outcome stays consumed either way.
			}
		}
	};

	pi.on("session_start", async (_event, ctx) => {
		clearInterval(timer);
		handled = new Map<string, number>();
		const ns = deriveNs(process.env, ctx.sessionManager.getSessionId());
		const dir = join(ROOT, ns);

		// Tasks that ended before this session started are history, not news.
		// Without this, /resume would replay every finished task at once.
		if (existsSync(dir)) {
			for (const entry of readdirSync(dir)) {
				if (!entry.endsWith(".done")) continue;
				const ended = mtime(join(dir, entry));
				if (ended) handled.set(entry.slice(0, -5), ended);
			}
		}

		timer = setInterval(() => poll(dir), POLL_MS);
		// Never keep the process alive on this timer alone.
		timer.unref?.();
	});

	pi.on("session_shutdown", async () => {
		clearInterval(timer);
		timer = undefined;
	});
}
