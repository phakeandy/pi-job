// Contract tests for the parts that break silently: where a job is looked up,
// whether reading it consumes the outcome, and what the exit codes mean.
// Wording of any message is deliberately not asserted — the messages change far
// more often than the behaviour.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const JOB = join(dirname(fileURLToPath(import.meta.url)), "..", "job.mjs");

// Every test gets its own TMPDIR, so the job root of one test cannot be seen by
// another. The tmux socket is shared, so tasks are named per test.
function sandbox(session = "11111111-2222-3333-4444-555555555555") {
	const dir = mkdtempSync(join(tmpdir(), "job-test-"));
	const env = { ...process.env, TMPDIR: dir, PI_SESSION_ID: session, JOB_NS: "" };
	const ns = session.slice(-8);
	return { dir, env, ns, root: join(dir, "pi-job", ns) };
}

function run(env, args) {
	try {
		const stdout = execFileSync(process.execPath, [JOB, ...args], {
			encoding: "utf8",
			env,
			stdio: ["ignore", "pipe", "pipe"],
		});
		return { code: 0, stdout };
	} catch (error) {
		return { code: error.status ?? -1, stdout: `${error.stdout ?? ""}${error.stderr ?? ""}` };
	}
}

// Deliberately reads the done file rather than `status`: status consumes the
// outcome, which is what the tests below are about.
async function settled(box, name) {
	for (let attempt = 0; attempt < 100; attempt += 1) {
		if (existsSync(join(box.root, `${name}.done`))) return;
		await new Promise((done) => setTimeout(done, 100));
	}
	throw new Error(`job ${name} never settled`);
}

test("a job is looked up under the tail of the session id", async () => {
	const box = sandbox("aaaaaaa1-2222-3333-4444-bbbbbbbb");
	assert.equal(run(box.env, ["start", "echo", "--", "true"]).code, 0);
	assert.ok(existsSync(join(box.dir, "pi-job", "bbbbbbbb", "echo.done")));
});

test("JOB_NS overrides the derivation", () => {
	const box = sandbox();
	box.env.JOB_NS = "custom";
	assert.equal(run(box.env, ["start", "echo", "--", "true"]).code, 0);
	assert.ok(existsSync(join(box.dir, "pi-job", "custom", "echo.done")));
});

test("wait returns the command's own exit code", async () => {
	const box = sandbox();
	run(box.env, ["start", "fail", "--", "sh", "-c", "exit 7"]);
	await settled(box, "fail");
	assert.equal(run(box.env, ["wait", "fail"]).code, 7);
});

test("wait on a running job is exit 4, not a hang", () => {
	const box = sandbox();
	run(box.env, ["start", "slow", "--", "sleep", "30"]);
	assert.equal(run(box.env, ["wait", "slow", "--timeout", "1"]).code, 4);
	run(box.env, ["kill", "slow"]);
});

test("wait, status, and logs each consume a settled job", async (t) => {
	for (const verb of ["wait", "status", "logs"]) {
		await t.test(verb, async () => {
			const box = sandbox();
			run(box.env, ["start", "t", "--", "true"]);
			await settled(box, "t");
			const ack = join(box.root, "t.ack");
			assert.equal(existsSync(ack), false, "a settling read happened too early");
			run(box.env, [verb, "t"]);
			assert.ok(existsSync(ack), `${verb} left the outcome unconsumed`);
		});
	}
});

test("ls and list agree", () => {
	const box = sandbox();
	run(box.env, ["start", "one", "--", "true"]);
	const first = (out) => (out.match(/^\S+/gm) ?? []).join(",");
	assert.equal(first(run(box.env, ["ls"]).stdout), first(run(box.env, ["list"]).stdout));
});

test("a missing or malformed name is a usage error", () => {
	const box = sandbox();
	assert.equal(run(box.env, ["status"]).code, 2);
	assert.equal(run(box.env, ["start", "bad name", "--", "true"]).code, 2);
});

test("kill is idempotent to the second call, which reports a missing job", async () => {
	const box = sandbox();
	run(box.env, ["start", "doomed", "--", "true"]);
	await settled(box, "doomed");
	assert.equal(run(box.env, ["kill", "doomed"]).code, 0);
	assert.equal(existsSync(join(box.root, "doomed.log")), false);
	assert.equal(run(box.env, ["kill", "doomed"]).code, 3);
});
