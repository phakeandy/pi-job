/**
 * job bash guard
 *
 * Pi's bash tool has no default timeout, so one command that never returns
 * blocks the turn with nothing to bound it. This extension gives every call a
 * deadline the model did not have to guess: a call without an explicit `timeout`
 * gets `JOB_BASH_TIMEOUT` (60 s by default), and the process is killed when it
 * expires.
 *
 * The timeout message is where the model learns what to do instead, so it is
 * extended with the two ways out: an explicit `timeout` for a command that
 * genuinely needs to block, or `job start` for one that should outlive the
 * turn.
 *
 * An explicit `timeout` from the model is left alone: it is a statement of
 * intent, and the schema already caps it.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const DEFAULT_TIMEOUT_SECONDS = 60;
const TIMEOUT_STATUS = /Command timed out after (\d+) seconds/;

function configuredTimeout(): number | undefined {
	const raw = process.env.JOB_BASH_TIMEOUT;
	if (raw === undefined || raw === "") return DEFAULT_TIMEOUT_SECONDS;
	const seconds = Number(raw);
	if (!Number.isFinite(seconds) || seconds < 0) return DEFAULT_TIMEOUT_SECONDS;
	return seconds || undefined;
}

export default function (pi: ExtensionAPI) {
	const timeout = configuredTimeout();
	if (timeout === undefined) return;

	pi.on("tool_call", (event) => {
		if (event.toolName !== "bash") return;
		const input = event.input as { timeout?: number };
		// `null` counts as absent: some providers spell an omitted optional field that way.
		if (input.timeout === undefined || input.timeout === null) input.timeout = timeout;
	});

	pi.on("tool_result", (event) => {
		if (event.toolName !== "bash" || !event.isError) return;
		const block = event.content[0];
		if (block?.type !== "text") return;
		const match = TIMEOUT_STATUS.exec(block.text);
		if (!match) return;

		const hint = [
			`\`bash\` stopped this command after ${match[1]}s; commands do not outlive the turn.`,
			`To let it run, start it detached: \`job start <name> -- <cmd>\` keeps running after the turn and wakes you with its exit code and output tail when it finishes.`,
			`If this turn needs the answer now, keep blocking: pass \`timeout: <seconds>\`, or start it as a job and block on \`job wait <name>\`.`,
		].join("\n");

		return {
			content: [{ type: "text" as const, text: `${block.text}\n\n${hint}` }],
			...(event.structuredContent === undefined ? {} : { structuredContent: event.structuredContent }),
		};
	});
}
