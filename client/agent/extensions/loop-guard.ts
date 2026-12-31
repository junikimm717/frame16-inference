/**
 * Tool-Loop Circuit Breaker Extension for Pi Coding Agent
 *
 * Prevents local models from burning dozens of turns in read/sed/bash loops:
 *  - Tracks recent tool signatures within an agent run (reset on user prompt or
 *    successful edit/write that mutates workspace state, or when Pi compacts the
 *    conversation, because the model then no longer has the earlier output).
 *  - Blocks the 3rd consecutive identical call, OR the 4th occurrence of an
 *    identical call inside the last 12 calls (catches A->B->C->D->A cycles).
 *  - Escalates to `{ block: true, terminate: true }` after 3 consecutive blocked
 *    strikes so a stuck model hands control straight back to the user.
 *  - Command: `/loopguard` shows stats or toggles on/off.
 */

import type { ExtensionAPI, ToolCallEvent, ToolCallEventResult } from "@earendil-works/pi-coding-agent";

const MAX_WINDOW = 12;
const MAX_CONSECUTIVE = 2; // block on 3rd consecutive identical call
const MAX_IN_WINDOW = 3; // block on 4th identical call within last MAX_WINDOW calls
const MAX_STRIKES = 3; // hard-terminate turn after 3 consecutive blocked calls

function stableStringify(val: unknown): string {
	if (val === null || typeof val !== "object") {
		return JSON.stringify(val);
	}
	if (Array.isArray(val)) {
		return "[" + val.map(stableStringify).join(",") + "]";
	}
	const keys = Object.keys(val as Record<string, unknown>).sort();
	return "{" + keys.map((k) => JSON.stringify(k) + ":" + stableStringify((val as Record<string, unknown>)[k])).join(",") + "}";
}

function signatureOf(event: ToolCallEvent): string {
	return `${event.toolName}:${stableStringify(event.input ?? {})}`;
}

export default function loopGuardExtension(pi: ExtensionAPI) {
	let enabled = true;
	let recent: string[] = [];
	let consecutiveBlocked = 0;
	let totalBlocked = 0;
	let totalTerminated = 0;

	const resetHistory = () => {
		recent = [];
		consecutiveBlocked = 0;
	};

	pi.on("session_start", () => {
		resetHistory();
		totalBlocked = 0;
		totalTerminated = 0;
	});

	pi.on("agent_start", () => {
		resetHistory();
	});

	// Also happens in the middle of a run. Reading the same thing again is then the only way to get it back.
	pi.on("session_compact", () => {
		resetHistory();
	});

	// Successful edit/write mutates files, so re-running reads/tests afterward is valid progress.
	pi.on("tool_result", (event) => {
		if (!event.isError && (event.toolName === "edit" || event.toolName === "write")) {
			resetHistory();
		}
	});

	pi.on("tool_call", (event, ctx): ToolCallEventResult | void => {
		if (!enabled || event.parentToolCallId) {
			return;
		}
		const sig = signatureOf(event);

		let consec = 0;
		for (let i = recent.length - 1; i >= 0; i--) {
			if (recent[i] === sig) consec++;
			else break;
		}
		let inWindow = 0;
		for (const s of recent) {
			if (s === sig) inWindow++;
		}

		const isLoop = consec >= MAX_CONSECUTIVE || inWindow >= MAX_IN_WINDOW;
		if (!isLoop) {
			recent.push(sig);
			if (recent.length > MAX_WINDOW) recent.shift();
			consecutiveBlocked = 0;
			return;
		}

		consecutiveBlocked++;
		totalBlocked++;
		const hardStop = consecutiveBlocked >= MAX_STRIKES;
		if (hardStop) {
			totalTerminated++;
			ctx.ui.notify(
				`Loop guard stopped turn after ${consecutiveBlocked} repeated ${event.toolName} calls.`,
				"warning",
			);
			return {
				block: true,
				terminate: true,
				reason:
					`Loop guard terminated this turn: you repeated the exact same '${event.toolName}' call ` +
					`(${consec >= MAX_CONSECUTIVE ? `${consec + 1}x in a row` : `${inWindow + 1}x in the last ${MAX_WINDOW} calls`}) ` +
					`even after being warned. Stop and wait for the user.`,
			};
		}

		const kind =
			consec >= MAX_CONSECUTIVE
				? `${consec + 1} times in a row`
				: `${inWindow + 1} times in the last ${MAX_WINDOW} tool calls`;
		return {
			block: true,
			reason:
				`Loop detected: you already ran this exact '${event.toolName}' call ${kind} with no file edits in between. ` +
				`Its output is still above in this conversation: use that. If it was cut off, ask for a smaller part of it, or go on with the next part. ` +
				`Do NOT re-run the same read/command — otherwise run your test script, edit a file, or report the blocker to the user.`,
		};
	});

	pi.registerCommand("loopguard", {
		description: "Show loop-guard stats or toggle (/loopguard on|off|reset)",
		handler: async (args, ctx) => {
			const sub = args.trim().toLowerCase();
			if (sub === "off") {
				enabled = false;
				ctx.ui.notify("Loop guard disabled.", "warning");
				return;
			}
			if (sub === "on") {
				enabled = true;
				resetHistory();
				ctx.ui.notify("Loop guard enabled.", "info");
				return;
			}
			if (sub === "reset") {
				resetHistory();
				ctx.ui.notify("Loop guard history cleared.", "info");
				return;
			}
			ctx.ui.notify(
				`Loop guard: ${enabled ? "ON" : "OFF"} · window=${recent.length}/${MAX_WINDOW} · blocked=${totalBlocked} · hard-stops=${totalTerminated}\n` +
					`Triggers: >${MAX_CONSECUTIVE} consecutive identical calls or >${MAX_IN_WINDOW} in ${MAX_WINDOW} calls (resets on user message, edit/write or compaction).`,
				"info",
			);
		},
	});
}
