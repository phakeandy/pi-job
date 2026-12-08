/**
 * job notify
 *
 * Watches the job namespaces of this session and, when a task writes its exit
 * code, injects the outcome as a message that triggers a turn. That makes
 * `job start` asynchronous end to end: the model starts the task, ends its turn,
 * and is woken when the task settles.
 *
 * The CLI stays the only source of truth: this file reads the same `<name>.done`
 * and `<name>.log` that `job status` reads, and writes nothing except `seen`
 * bookkeeping. It never starts, stops, or interprets a task.
 *
 * Any settling read consumes the outcome: `wait`, `status`, and `logs` all write
 * `<name>.ack`, so a task the model already read inside its turn does not come
 * back later as a second, stale turn.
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

const ROOT = join(tmpdir(), "pi-job");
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
 * The namespaces this session owns. `JOB_NS` overrides, mirroring the CLI's
 * `namespace()`. Otherwise both derivations of the session id are watched: the
 * CLI has keyed tasks off the last eight characters (the random tail) and before
 * that off the first eight (the UUIDv7 timestamp). Watching both means a session
 * that straddles the change, or an install whose extension and CLI disagree,
 * still sees its own tasks — the mismatch that once replayed 29 finished tasks
 * as stale receipts in a single burst.
 */
function deriveNamespaces(env: NodeJS.ProcessEnv, sessionId: string): string[] {
	const explicit = env.JOB_NS;
	if (explicit) return [explicit];
	const names = new Set([sessionId.slice(-8), sessionId.slice(0, 8)]);
	names.delete("");
	return [...names];
}

export default function (pi: ExtensionAPI) {
	let timer: ReturnType<typeof setInterval> | undefined;
	// "<namespace>/<name>" -> done mtime already handled (announced, acked, or
	// pre-existing). Keyed by namespace too: the same task name can exist in two.
	let handled = new Map<string, number>();

	const poll = (ns: string) => {
		const dir = join(ROOT, ns);
		let entries: string[];
		try {
			entries = readdirSync(dir);
		} catch {
			return;
		}
		for (const entry of entries) {
			if (!entry.endsWith(".done")) continue;
			const name = entry.slice(0, -5);
			const key = `${ns}/${name}`;
			const done = join(dir, entry);
			const ended = mtime(done);
			if (!ended) continue;
			if (handled.get(key) === ended) continue;

			const code = readDone(done);
			if (code === undefined) continue; // still being written

			// The model already read this outcome; stay quiet.
			if (mtime(join(dir, `${name}.ack`)) >= ended) {
				handled.set(key, ended);
				continue;
			}

			// Claim it before sending: a throwing send must not loop. It must not
			// take the poller down either, hence the catch around the send.
			handled.set(key, ended);

			const log = join(dir, `${name}.log`);
			const bytes = sizeOf(log);
			const started = startedAt(join(dir, `${name}.started`));
			const parts = [`${name} finished`, `exit=${code}`];
			if (started) parts.push(`elapsed=${since(ended - started)}`);
			if (bytes >= CAP) parts.push("capped=1");
			parts.push(`job logs ${name}`);
			const body = tail(log, TAIL_LINES);

			try {
				pi.sendMessage(
					{
						customType: "job",
						content: [parts.join(" · "), body && "---", body]
							.filter(Boolean)
							.join("\n"),
						display: true,
						details: { name, namespace: ns, exit: code, log },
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
		const namespaces = deriveNamespaces(process.env, ctx.sessionManager.getSessionId());

		// Tasks that ended before this session started are history, not news.
		// Without this, /resume would replay every finished task at once.
		for (const ns of namespaces) {
			const dir = join(ROOT, ns);
			if (!existsSync(dir)) continue;
			for (const entry of readdirSync(dir)) {
				if (!entry.endsWith(".done")) continue;
				const ended = mtime(join(dir, entry));
				if (ended) handled.set(`${ns}/${entry.slice(0, -5)}`, ended);
			}
		}

		timer = setInterval(() => {
			for (const ns of namespaces) poll(ns);
		}, POLL_MS);
		// Never keep the process alive on this timer alone.
		timer.unref?.();
	});

	pi.on("session_shutdown", async () => {
		clearInterval(timer);
		timer = undefined;
	});
}
