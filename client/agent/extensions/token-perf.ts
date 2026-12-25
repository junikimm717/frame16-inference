/**
 * Live Token Performance + Hardware Telemetry Extension for Pi Coding Agent
 *
 * Displays real-time token generation & hardware telemetry in the footer status
 * line, inline working indicator, and optional sparkline widget:
 *  - Live rolling tok/s + turn-average tok/s + ms/tok
 *  - Live rolling MTP speculative decoding acceptance % + turn avg + tok/step
 *  - Exact llama-server timings via `provider_stream_event` (zero polling)
 *  - Live prompt prefill progress, prefill tok/s, and KV cache hit rate
 *  - Decode-start ramp checkpoints (0-0.5s, 0.5-1.5s, 1.5-3s, 3s+)
 *  - Live GPU (P-state, SM MHz, W, temp, VRAM, throttle) & CPU (pinned MHz, temp)
 *    read from `framechat/telemetry-latest.json` (zero hardcoded paths)
 *  - Strips max_tokens on local endpoints so llama-server uses full context window
 *
 * Commands:
 *  - /perf         Show detailed last-turn, ramp-up, hardware & session breakdown
 *  - /perf widget  Toggle live tok/s sparkline widget above the editor
 *  - /perf hw      Toggle compact GPU/CPU hardware readout in the status bar
 *  - /perf reset   Reset session performance counters
 */

import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

interface LlamaTimings {
	cache_n?: number;
	prompt_n?: number;
	prompt_ms?: number;
	prompt_per_token_ms?: number;
	prompt_per_second?: number;
	predicted_n?: number;
	predicted_ms?: number;
	predicted_per_token_ms?: number;
	predicted_per_second?: number;
	draft_n?: number;
	draft_n_accepted?: number;
}

interface LlamaPromptProgress {
	total?: number;
	cache?: number;
	processed?: number;
	time_ms?: number;
}

interface RawStreamChunk {
	timings?: LlamaTimings;
	prompt_progress?: LlamaPromptProgress;
	choices?: Array<{
		delta?: {
			content?: string | null;
			reasoning_content?: string | null;
			reasoning?: string | null;
			tool_calls?: Array<{
				function?: { name?: string };
				custom?: { name?: string };
			}>;
		};
	}>;
}

interface HardwareSnapshot {
	ts: number;
	gpu?: {
		pstate?: string;
		sm_mhz?: number;
		mem_mhz?: number;
		power_w?: number;
		temp_c?: number;
		util_pct?: number;
		vram_used_mib?: number;
		vram_total_mib?: number;
		throttle?: string[];
		throttled?: boolean;
		power_capped?: boolean;
	} | null;
	cpu?: {
		gov?: string;
		epp?: string;
		min_mhz?: number;
		avg_mhz?: number;
		max_mhz?: number;
		temp_c?: number;
		fans_rpm?: number[];
		ac_online?: boolean;
	} | null;
}

interface SamplePoint {
	ts: number;
	tokens: number;
	draftN: number;
	draftAcc: number;
}

interface RampMark {
	label: string;
	tps: number;
	stepsPerSec: number;
	pstate?: string;
	smMhz?: number;
	cpuMhz?: number;
}

interface TurnSnapshot {
	turnNum: number;
	avgTps: number;
	peakTps: number;
	msPerTok: number;
	avgStepsPerSec: number;
	msPerStep: number;
	steps: number;
	ttftMs: number | null;
	outputTokens: number;
	promptNew: number;
	promptCache: number;
	promptTps: number;
	draftN: number;
	draftAcc: number;
	tokPerStep: number;
	elapsedMs: number;
	exactServer: boolean;
	ramp: RampMark[];
}

type Phase = "idle" | "waiting" | "prefill" | "thinking" | "writing" | "toolcall" | "tool";

const SPARK_CHARS = ["▁", "▂", "▃", "▄", "▅", "▆", "▇", "█"];
const ROLLING_WINDOW_MS = 1200;
const UI_TICK_MS = 100;
const HW_POLL_MS = 200;
const HW_STALE_SEC = 5.0;
const MAX_SPARK_POINTS = 18;
const MAX_HISTORY = 12;

const EXT_DIR = dirname(fileURLToPath(import.meta.url));
const TELEMETRY_PATH = process.env.PI_TELEMETRY_FILE || resolve(EXT_DIR, "../../../framechat/telemetry-latest.json");

function fmtTok(n: number): string {
	if (n < 1000) return `${Math.round(n)}`;
	if (n < 10000) return `${(n / 1000).toFixed(1)}k`;
	return `${Math.round(n / 1000)}k`;
}

function fmtMs(ms: number): string {
	if (ms < 1000) return `${Math.round(ms)}ms`;
	return `${(ms / 1000).toFixed(1)}s`;
}

function renderSparkline(values: number[]): string {
	if (values.length === 0) return "";
	let min = Infinity;
	let max = -Infinity;
	for (const v of values) {
		if (v < min) min = v;
		if (v > max) max = v;
	}
	const span = Math.max(1, max - min);
	return values
		.map((v) => {
			const idx = Math.min(SPARK_CHARS.length - 1, Math.max(0, Math.round(((v - min) / span) * (SPARK_CHARS.length - 1))));
			return SPARK_CHARS[idx];
		})
		.join("");
}

function estimateDeltaTokens(text: string): number {
	if (!text) return 0;
	if (text.length <= 24) return 1;
	return Math.max(1, Math.round(text.length / 4));
}

export default function tokenPerfExtension(pi: ExtensionAPI) {
	// Per-request live state
	let phase: Phase = "idle";
	let activeToolName = "";
	let reqStartMs = 0;
	let firstTokMs: number | null = null;
	let toolStartMs = 0;

	let estTokens = 0;
	let lastTimings: LlamaTimings | null = null;
	let lastProgress: LlamaPromptProgress | null = null;
	let samples: SamplePoint[] = [];
	let liveTpsHistory: number[] = [];
	let turnPeakTps = 0;
	let lastSparkSampleMs = 0;

	// Decode ramp-up checkpoint tracking (relative to firstTokMs)
	let rampMarks: RampMark[] = [];
	let lastRampToks = 0;
	let lastRampSteps = 0;
	let lastRampDecodeMs = 0;
	let nextRampIdx = 0;
	const RAMP_WINDOWS: Array<{ label: string; endMs: number }> = [
		{ label: "0-0.5s", endMs: 500 },
		{ label: "0.5-1.5s", endMs: 1500 },
		{ label: "1.5-3s", endMs: 3000 },
	];

	// Hardware snapshot cache (from framechat/telemetry-latest.json)
	let hwCache: HardwareSnapshot | null = null;
	let lastHwReadMs = 0;

	// Session aggregates
	let turnCounter = 0;
	let lastTurn: TurnSnapshot | null = null;
	let history: TurnSnapshot[] = [];
	let sessGenTokens = 0;
	let sessGenSteps = 0;
	let sessGenMs = 0;
	let sessPeakTps = 0;
	let sessDraftN = 0;
	let sessDraftAcc = 0;
	let sessPromptNew = 0;
	let sessPromptCache = 0;

	// UI state
	let showWidget = false;
	let showHw = true;
	let latestCtx: ExtensionContext | undefined;
	let uiTimer: ReturnType<typeof setInterval> | null = null;
	let lastPaintMs = 0;

	function readHardware(now: number): HardwareSnapshot | null {
		if (now - lastHwReadMs < HW_POLL_MS) {
			return hwCache;
		}
		lastHwReadMs = now;
		try {
			const raw = readFileSync(TELEMETRY_PATH, "utf8");
			const parsed = JSON.parse(raw) as HardwareSnapshot;
			const ageSec = Date.now() / 1000 - (parsed.ts ?? 0);
			hwCache = ageSec <= HW_STALE_SEC ? parsed : null;
		} catch {
			hwCache = null;
		}
		return hwCache;
	}

	function resetTurnState() {
		reqStartMs = performance.now();
		firstTokMs = null;
		phase = "waiting";
		activeToolName = "";
		estTokens = 0;
		lastTimings = null;
		lastProgress = null;
		samples = [];
		turnPeakTps = 0;
		lastSparkSampleMs = 0;
		rampMarks = [];
		lastRampToks = 0;
		lastRampSteps = 0;
		lastRampDecodeMs = 0;
		nextRampIdx = 0;
	}

	function resetSessionState() {
		turnCounter = 0;
		lastTurn = null;
		history = [];
		sessGenTokens = 0;
		sessGenSteps = 0;
		sessGenMs = 0;
		sessPeakTps = 0;
		sessDraftN = 0;
		sessDraftAcc = 0;
		sessPromptNew = 0;
		sessPromptCache = 0;
		liveTpsHistory = [];
	}

	function currentTokens(): number {
		if (lastTimings?.predicted_n && lastTimings.predicted_n > 0) {
			return lastTimings.predicted_n;
		}
		return estTokens;
	}

	function computeSteps(predN: number, draftAcc: number): number {
		if (predN <= 1) return 0;
		const genTok = predN - 1;
		return draftAcc > 0 ? Math.max(1, genTok - draftAcc) : genTok;
	}

	function currentSteps(): number {
		return computeSteps(currentTokens(), lastTimings?.draft_n_accepted ?? 0);
	}

	function recordRampIfDue(now: number) {
		if (firstTokMs === null || nextRampIdx >= RAMP_WINDOWS.length) return;
		const decodeMs = now - firstTokMs;
		const win = RAMP_WINDOWS[nextRampIdx]!;
		if (decodeMs < win.endMs) return;

		const toks = currentTokens();
		const st = currentSteps();
		const dTok = Math.max(0, toks - lastRampToks);
		const dSteps = Math.max(0, st - lastRampSteps);
		const dtSec = Math.max(0.05, (decodeMs - lastRampDecodeMs) / 1000);
		const hw = readHardware(now);
		rampMarks.push({
			label: win.label,
			tps: dTok / dtSec,
			stepsPerSec: dSteps / dtSec,
			pstate: hw?.gpu?.pstate,
			smMhz: hw?.gpu?.sm_mhz,
			cpuMhz: hw?.cpu?.avg_mhz,
		});
		lastRampToks = toks;
		lastRampSteps = st;
		lastRampDecodeMs = decodeMs;
		nextRampIdx++;
	}

	function computeRollingTps(now: number): number {
		const cutoff = now - ROLLING_WINDOW_MS;
		while (samples.length > 2 && samples[0]!.ts < cutoff) {
			samples.shift();
		}
		if (samples.length >= 2) {
			const first = samples[0]!;
			const last = samples[samples.length - 1]!;
			const dtSec = (last.ts - first.ts) / 1000;
			const dTok = last.tokens - first.tokens;
			if (dtSec >= 0.12 && dTok >= 2) {
				return dTok / dtSec;
			}
		}
		return computeAvgTps(now);
	}

	function computeRollingStepsPerSec(now: number): number {
		const cutoff = now - ROLLING_WINDOW_MS;
		while (samples.length > 2 && samples[0]!.ts < cutoff) {
			samples.shift();
		}
		if (samples.length >= 2) {
			const first = samples[0]!;
			const last = samples[samples.length - 1]!;
			const dtSec = (last.ts - first.ts) / 1000;
			const dTok = last.tokens - first.tokens;
			const dAcc = last.draftAcc - first.draftAcc;
			const dSteps = Math.max(0, dTok - dAcc);
			if (dtSec >= 0.12 && dSteps >= 1) {
				return dSteps / dtSec;
			}
		}
		return computeAvgStepsPerSec(now);
	}

	function computeAvgTps(now: number): number {
		if (
			lastTimings?.predicted_n &&
			lastTimings.predicted_n >= 2 &&
			lastTimings.predicted_per_second &&
			lastTimings.predicted_per_second > 0
		) {
			return lastTimings.predicted_per_second;
		}
		if (
			lastTimings?.predicted_n &&
			lastTimings.predicted_n >= 2 &&
			lastTimings.predicted_ms &&
			lastTimings.predicted_ms >= 5
		) {
			return ((lastTimings.predicted_n - 1) * 1000) / lastTimings.predicted_ms;
		}
		if (firstTokMs !== null) {
			const dtSec = (now - firstTokMs) / 1000;
			const toks = currentTokens();
			if (dtSec >= 0.08 && toks >= 2) {
				return (toks - 1) / dtSec;
			}
		}
		return 0;
	}

	function computeAvgStepsPerSec(now: number): number {
		const steps = currentSteps();
		if (steps <= 0) return 0;
		if (lastTimings?.predicted_ms && lastTimings.predicted_ms >= 5) {
			return (steps * 1000) / lastTimings.predicted_ms;
		}
		if (firstTokMs !== null) {
			const dtSec = (now - firstTokMs) / 1000;
			if (dtSec >= 0.08) {
				return steps / dtSec;
			}
		}
		return 0;
	}

	function computeMsPerTok(avgTps: number): number {
		if (lastTimings?.predicted_per_token_ms && lastTimings.predicted_per_token_ms > 0) {
			return lastTimings.predicted_per_token_ms;
		}
		return avgTps > 0 ? 1000 / avgTps : 0;
	}

	function computeSpecStats(now: number): {
		draftN: number;
		draftAcc: number;
		avgPct: number;
		livePct: number;
		tokPerStep: number;
	} | null {
		const draftN = lastTimings?.draft_n ?? 0;
		const draftAcc = lastTimings?.draft_n_accepted ?? 0;
		if (draftN <= 0) return null;
		const predN = currentTokens();
		const steps = computeSteps(predN, draftAcc);
		const avgPct = (100 * draftAcc) / draftN;
		const tokPerStep = steps > 0 && predN > 1 ? (predN - 1) / steps : 0;

		let livePct = avgPct;
		const cutoff = now - ROLLING_WINDOW_MS;
		while (samples.length > 2 && samples[0]!.ts < cutoff) {
			samples.shift();
		}
		if (samples.length >= 2) {
			const first = samples[0]!;
			const last = samples[samples.length - 1]!;
			const dDraft = last.draftN - first.draftN;
			const dAcc = last.draftAcc - first.draftAcc;
			if (dDraft >= 6 && dAcc >= 0) {
				livePct = Math.min(100, (100 * dAcc) / dDraft);
			}
		}
		return { draftN, draftAcc, avgPct, livePct, tokPerStep };
	}

	function colorTps(ctx: ExtensionContext, tps: number, label: string): string {
		const theme = ctx.ui.theme;
		if (tps >= 100) return theme.bold(theme.fg("success", label));
		if (tps >= 50) return theme.bold(theme.fg("accent", label));
		if (tps >= 20) return theme.fg("warning", label);
		return theme.fg("error", label);
	}

	function colorSteps(ctx: ExtensionContext, sps: number, label: string): string {
		const theme = ctx.ui.theme;
		if (sps >= 50) return theme.fg("success", label);
		if (sps >= 35) return theme.fg("accent", label);
		if (sps >= 25) return theme.fg("warning", label);
		return theme.fg("error", label);
	}

	function colorSpec(ctx: ExtensionContext, pct: number, label: string): string {
		const theme = ctx.ui.theme;
		if (pct >= 60) return theme.fg("success", label);
		if (pct >= 40) return theme.fg("warning", label);
		return theme.fg("error", label);
	}

	function formatHwPill(ctx: ExtensionContext, now: number): string | null {
		if (!showHw) return null;
		const hw = readHardware(now);
		if (!hw) return null;
		const theme = ctx.ui.theme;
		const bits: string[] = [];
		const g = hw.gpu;
		const c = hw.cpu;
		if (g) {
			const smGhz = g.sm_mhz ? `${(g.sm_mhz / 1000).toFixed(1)}G` : "";
			const pwrCap = g.power_capped || (g.throttle ?? []).includes("sw_power_cap");
			const pwr = g.power_w !== undefined ? `${Math.round(g.power_w)}W${pwrCap ? "·PWR" : ""}` : "";
			const temp = g.temp_c !== undefined ? `${g.temp_c}°C` : "";
			const badReasons = (g.throttle ?? []).filter(
				(t) => t !== "gpu_idle" && t !== "display_clock" && t !== "sw_power_cap",
			);
			const gpuStr = ["GPU", g.pstate ?? "", smGhz, pwr, temp].filter(Boolean).join(" ");
			if (g.throttled && badReasons.length > 0) {
				bits.push(theme.fg("error", `${gpuStr} THR[${badReasons.join(",")}]`));
			} else if (g.pstate && g.pstate !== "P0" && phase !== "idle") {
				bits.push(theme.fg("warning", gpuStr));
			} else {
				bits.push(theme.fg("dim", gpuStr));
			}
			if (g.vram_used_mib && g.vram_used_mib >= 7650) {
				bits.push(theme.fg("warning", `VRAM ${(g.vram_used_mib / 1024).toFixed(2)}G`));
			}
		}
		if (c && c.avg_mhz) {
			bits.push(theme.fg("dim", `CPU ${(c.avg_mhz / 1000).toFixed(1)}G`));
		}
		return bits.length > 0 ? bits.join(theme.fg("dim", " ")) : null;
	}

	function formatLiveStatus(ctx: ExtensionContext, now: number): { status: string; working?: string; widget?: string[] } {
		const theme = ctx.ui.theme;
		const sep = theme.fg("dim", " · ");
		const hwPill = formatHwPill(ctx, now);

		if (phase === "waiting" || phase === "prefill") {
			const waitMs = Math.max(0, now - reqStartMs);
			const prog = lastProgress;
			const parts: string[] = [];

			if (prog && prog.total && prog.total > 0) {
				const proc = prog.processed ?? 0;
				const cache = prog.cache ?? lastTimings?.cache_n ?? 0;
				const pct = Math.min(100, Math.round((100 * proc) / prog.total));
				parts.push(theme.bold(theme.fg("accent", `⚡ prefill ${fmtTok(proc)}/${fmtTok(prog.total)} (${pct}%)`)));
				if (cache > 0) {
					const cachePct = Math.round((100 * cache) / prog.total);
					parts.push(theme.fg("success", `cache ${fmtTok(cache)} (${cachePct}%)`));
				}
				if (lastTimings?.prompt_per_second && lastTimings.prompt_per_second > 0) {
					parts.push(theme.fg("dim", `${Math.round(lastTimings.prompt_per_second)} t/s`));
				}
			} else {
				parts.push(theme.fg("accent", "⚡ prefilling prompt"));
			}
			parts.push(theme.fg("dim", fmtMs(waitMs)));
			if (hwPill) parts.push(hwPill);

			const working =
				prog && prog.total && prog.total > 0
					? `prefill ${fmtTok(prog.processed ?? 0)}/${fmtTok(prog.total)} (${Math.min(100, Math.round((100 * (prog.processed ?? 0)) / prog.total))}%) · ${fmtMs(waitMs)}`
					: `prefilling · ${fmtMs(waitMs)}`;

			return {
				status: parts.join(sep),
				working,
				widget: showWidget ? [parts.join(sep)] : undefined,
			};
		}

		if (phase === "thinking" || phase === "writing" || phase === "toolcall") {
			recordRampIfDue(now);
			const rollingTps = computeRollingTps(now);
			const avgTps = computeAvgTps(now);
			const displayTps = rollingTps > 0 ? rollingTps : avgTps;
			const rollingSteps = computeRollingStepsPerSec(now);
			const avgSteps = computeAvgStepsPerSec(now);
			const displaySteps = rollingSteps > 0 ? rollingSteps : avgSteps;
			const msPerStep = displaySteps > 0 ? 1000 / displaySteps : 0;
			const msPerTok = computeMsPerTok(avgTps);
			const toks = currentTokens();
			const spec = computeSpecStats(now);
			const ttft = firstTokMs !== null ? firstTokMs - reqStartMs : lastTimings?.prompt_ms ?? null;
			const elapsed = Math.max(0, now - reqStartMs);

			if (toks >= 4 && displayTps > 0) {
				if (displayTps > turnPeakTps) turnPeakTps = displayTps;
				if (displayTps > sessPeakTps) sessPeakTps = displayTps;
				if (now - lastSparkSampleMs >= 250) {
					lastSparkSampleMs = now;
					liveTpsHistory.push(displayTps);
					if (liveTpsHistory.length > MAX_SPARK_POINTS) liveTpsHistory.shift();
				}
			}

			const phaseLabel =
				phase === "thinking"
					? "thinking"
					: phase === "toolcall"
						? activeToolName
							? `tool:${activeToolName}`
							: "tool call"
						: "writing";

			const parts: string[] = [];
			if (displayTps > 0) {
				const avgSuffix = avgTps > 0 && Math.abs(displayTps - avgTps) >= 2 ? `avg ${avgTps.toFixed(1)}` : "";
				const msSuffix = msPerTok > 0 ? `${msPerTok.toFixed(1)}ms` : "";
				const detail = [avgSuffix, msSuffix].filter(Boolean).join(" · ");
				parts.push(
					colorTps(ctx, displayTps, `⚡ ${displayTps.toFixed(1)} t/s`) + (detail ? theme.fg("dim", ` (${detail})`) : ""),
				);
			} else {
				parts.push(theme.fg("accent", "⚡ streaming"));
			}

			if (displaySteps > 0) {
				const msStepStr = msPerStep > 0 ? theme.fg("dim", ` (${msPerStep.toFixed(1)}ms)`) : "";
				parts.push(colorSteps(ctx, displaySteps, `${displaySteps.toFixed(1)} st/s`) + msStepStr);
			}

			if (spec) {
				const stepStr = spec.tokPerStep > 0 ? ` ${spec.tokPerStep.toFixed(2)}t/st` : "";
				const avgSpecStr =
					Math.abs(spec.livePct - spec.avgPct) >= 6 ? theme.fg("dim", ` (avg ${Math.round(spec.avgPct)}%)`) : "";
				parts.push(colorSpec(ctx, spec.livePct, `spec ${Math.round(spec.livePct)}%${stepStr}`) + avgSpecStr);
			}

			parts.push(theme.fg("dim", `↓${fmtTok(toks)}`));
			if (ttft !== null && ttft > 0) {
				parts.push(theme.fg("dim", `ttft ${fmtMs(ttft)}`));
			}
			parts.push(theme.fg("accent", `${phaseLabel} ${fmtMs(elapsed)}`));
			if (hwPill) parts.push(hwPill);

			const workingParts: string[] = [phaseLabel];
			if (displayTps > 0) workingParts.push(`${displayTps.toFixed(1)} t/s`);
			if (displaySteps > 0) workingParts.push(`${displaySteps.toFixed(1)} st/s`);
			if (spec) workingParts.push(`spec ${Math.round(spec.livePct)}%`);
			workingParts.push(`↓${fmtTok(toks)} tok`);
			workingParts.push(fmtMs(elapsed));

			let widget: string[] | undefined;
			if (showWidget) {
				const spark = renderSparkline(liveTpsHistory);
				const wParts = [
					displayTps > 0 ? colorTps(ctx, displayTps, `⚡ ${displayTps.toFixed(1)} t/s`) : theme.fg("accent", "⚡ streaming"),
					displaySteps > 0 ? colorSteps(ctx, displaySteps, `${displaySteps.toFixed(1)} st/s`) : "",
					spark ? theme.fg("accent", `[${spark}]`) : "",
					turnPeakTps > 0 ? theme.fg("dim", `peak ${turnPeakTps.toFixed(1)}`) : "",
					spec ? colorSpec(ctx, spec.livePct, `spec ${Math.round(spec.livePct)}% (avg ${Math.round(spec.avgPct)}% · ${spec.tokPerStep.toFixed(2)}t/st)`) : "",
					hwPill ?? "",
				].filter(Boolean);
				widget = [wParts.join("  ")];
			}

			return {
				status: parts.join(sep),
				working: workingParts.join(" · "),
				widget,
			};
		}

		if (phase === "tool") {
			const toolElapsed = Math.max(0, now - toolStartMs);
			const parts: string[] = [theme.fg("accent", `⚙ ${activeToolName || "tool"} ${fmtMs(toolElapsed)}`)];
			if (lastTurn && lastTurn.avgTps > 0) {
				const stBit = lastTurn.avgStepsPerSec > 0 ? ` · ${lastTurn.avgStepsPerSec.toFixed(1)} st/s` : "";
				parts.push(theme.fg("dim", `last ${lastTurn.avgTps.toFixed(1)} t/s${stBit}`));
				if (lastTurn.draftN > 0) {
					parts.push(theme.fg("dim", `spec ${Math.round((100 * lastTurn.draftAcc) / lastTurn.draftN)}%`));
				}
			}
			if (hwPill) parts.push(hwPill);
			return {
				status: parts.join(sep),
				working: `running ${activeToolName || "tool"} · ${fmtMs(toolElapsed)}`,
				widget: showWidget ? [parts.join(sep)] : undefined,
			};
		}

		// Idle state: show last turn + session summary + hw
		if (!lastTurn) {
			const idleParts = [theme.fg("dim", "⚡ perf ready (/perf)")];
			if (hwPill) idleParts.push(hwPill);
			return {
				status: idleParts.join(sep),
				widget: showWidget ? [idleParts.join(sep)] : undefined,
			};
		}

		const parts: string[] = [];
		if (lastTurn.avgTps > 0) {
			const msStr = lastTurn.msPerTok > 0 ? ` (${lastTurn.msPerTok.toFixed(1)}ms)` : "";
			parts.push(theme.fg("success", "✓ ") + colorTps(ctx, lastTurn.avgTps, `${lastTurn.avgTps.toFixed(1)} t/s`) + theme.fg("dim", msStr));
		} else {
			parts.push(theme.fg("success", "✓ done"));
		}

		if (lastTurn.avgStepsPerSec > 0) {
			const msStepStr = lastTurn.msPerStep > 0 ? theme.fg("dim", ` (${lastTurn.msPerStep.toFixed(1)}ms)`) : "";
			parts.push(colorSteps(ctx, lastTurn.avgStepsPerSec, `${lastTurn.avgStepsPerSec.toFixed(1)} st/s`) + msStepStr);
		}

		if (lastTurn.draftN > 0) {
			const pct = (100 * lastTurn.draftAcc) / lastTurn.draftN;
			const stepStr = lastTurn.tokPerStep > 0 ? ` ${lastTurn.tokPerStep.toFixed(2)}t/st` : "";
			parts.push(colorSpec(ctx, pct, `spec ${Math.round(pct)}%${stepStr}`));
		}

		if (lastTurn.outputTokens > 0) {
			parts.push(theme.fg("dim", `↓${fmtTok(lastTurn.outputTokens)}`));
		}
		if (lastTurn.ttftMs !== null && lastTurn.ttftMs > 0) {
			parts.push(theme.fg("dim", `ttft ${fmtMs(lastTurn.ttftMs)}`));
		}
		if (lastTurn.promptNew > 0 || lastTurn.promptCache > 0) {
			const totalP = lastTurn.promptNew + lastTurn.promptCache;
			const cachePct = totalP > 0 ? Math.round((100 * lastTurn.promptCache) / totalP) : 0;
			const ppSpeed = lastTurn.promptTps > 0 ? `${Math.round(lastTurn.promptTps)} t/s ` : "";
			parts.push(theme.fg("dim", `pp ${ppSpeed}(cache ${cachePct}%)`));
		}
		if (history.length > 1 && sessGenMs > 0) {
			const sessAvg = (sessGenTokens * 1000) / sessGenMs;
			parts.push(theme.fg("dim", `sess ${sessAvg.toFixed(1)} avg/${sessPeakTps.toFixed(1)} pk`));
		}
		if (hwPill) parts.push(hwPill);

		let widget: string[] | undefined;
		if (showWidget) {
			const spark = renderSparkline(liveTpsHistory);
			widget = [parts.join(sep) + (spark ? "  " + theme.fg("dim", `[${spark}]`) : "")];
		}

		return {
			status: parts.join(sep),
			widget,
		};
	}

	function paintUI(ctx: ExtensionContext | undefined, force = false) {
		if (!ctx || !ctx.hasUI) return;
		const now = performance.now();
		if (!force && now - lastPaintMs < UI_TICK_MS - 10) return;
		lastPaintMs = now;

		const rendered = formatLiveStatus(ctx, now);
		ctx.ui.setStatus("token-perf", rendered.status);
		if (rendered.working !== undefined) {
			ctx.ui.setWorkingMessage(rendered.working);
		}
		if (showWidget && rendered.widget) {
			ctx.ui.setWidget("token-perf", rendered.widget, { placement: "aboveEditor" });
		}
	}

	function startTicker(ctx: ExtensionContext) {
		latestCtx = ctx;
		if (!ctx.hasUI) return;
		if (uiTimer) return;
		uiTimer = setInterval(() => {
			paintUI(latestCtx, true);
		}, UI_TICK_MS);
		if (typeof uiTimer.unref === "function") {
			uiTimer.unref();
		}
	}

	function stopTicker() {
		if (uiTimer) {
			clearInterval(uiTimer);
			uiTimer = null;
		}
	}

	function finalizeTurn(ctx: ExtensionContext, msg?: AssistantMessage) {
		const now = performance.now();
		recordRampIfDue(now);
		const exactServer = !!(lastTimings && ((lastTimings.predicted_n ?? 0) > 0 || (lastTimings.prompt_n ?? 0) > 0));
		const outputTokens =
			lastTimings?.predicted_n ??
			(msg?.usage?.output && msg.usage.output > 0 ? msg.usage.output : estTokens);

		if (outputTokens <= 0 && !exactServer) {
			return;
		}

		// Final steady-state bucket (3s+) if turn lasted past 3.5s
		const finalSteps = computeSteps(outputTokens, lastTimings?.draft_n_accepted ?? 0);
		if (firstTokMs !== null && nextRampIdx >= RAMP_WINDOWS.length) {
			const decodeMs = now - firstTokMs;
			if (decodeMs - lastRampDecodeMs >= 400 && outputTokens > lastRampToks) {
				const hw = readHardware(now);
				const dtSec = (decodeMs - lastRampDecodeMs) / 1000;
				rampMarks.push({
					label: "3s+",
					tps: (outputTokens - lastRampToks) / dtSec,
					stepsPerSec: Math.max(0, finalSteps - lastRampSteps) / dtSec,
					pstate: hw?.gpu?.pstate,
					smMhz: hw?.gpu?.sm_mhz,
					cpuMhz: hw?.cpu?.avg_mhz,
				});
			}
		}

		const avgTps = computeAvgTps(now);
		const msPerTok = computeMsPerTok(avgTps);
		const elapsedMs = Math.max(0, now - reqStartMs);
		const genMs =
			lastTimings?.predicted_ms && lastTimings.predicted_ms > 0
				? lastTimings.predicted_ms
				: firstTokMs !== null
					? Math.max(1, now - firstTokMs)
					: avgTps > 0
						? (outputTokens * 1000) / avgTps
						: elapsedMs;
		const ttftMs =
			firstTokMs !== null
				? firstTokMs - reqStartMs
				: lastTimings?.prompt_ms && lastTimings.prompt_ms > 0
					? lastTimings.prompt_ms
					: null;

		const draftN = lastTimings?.draft_n ?? 0;
		const draftAcc = lastTimings?.draft_n_accepted ?? 0;
		const steps = computeSteps(outputTokens, draftAcc);
		const tokPerStep = draftN > 0 && steps > 0 && outputTokens > 1 ? (outputTokens - 1) / steps : 0;
		const avgStepsPerSec = steps > 0 && genMs >= 5 ? (steps * 1000) / genMs : 0;
		const msPerStep = avgStepsPerSec > 0 ? 1000 / avgStepsPerSec : 0;

		const promptNew = lastTimings?.prompt_n ?? msg?.usage?.input ?? 0;
		const promptCache = lastTimings?.cache_n ?? msg?.usage?.cacheRead ?? 0;
		const promptTps = lastTimings?.prompt_per_second ?? 0;

		turnCounter++;
		const snap: TurnSnapshot = {
			turnNum: turnCounter,
			avgTps,
			peakTps: Math.max(turnPeakTps, avgTps),
			msPerTok,
			avgStepsPerSec,
			msPerStep,
			steps,
			ttftMs,
			outputTokens,
			promptNew,
			promptCache,
			promptTps,
			draftN,
			draftAcc,
			tokPerStep,
			elapsedMs,
			exactServer,
			ramp: rampMarks.slice(),
		};

		lastTurn = snap;
		history.push(snap);
		if (history.length > MAX_HISTORY) history.shift();

		if (outputTokens > 0 && genMs > 0) {
			sessGenTokens += outputTokens;
			sessGenSteps += steps;
			sessGenMs += genMs;
		}
		if (snap.peakTps > sessPeakTps) sessPeakTps = snap.peakTps;
		sessDraftN += draftN;
		sessDraftAcc += draftAcc;
		sessPromptNew += promptNew;
		sessPromptCache += promptCache;

		phase = "idle";
		if (ctx.hasUI) {
			ctx.ui.setWorkingMessage();
		}
		paintUI(ctx, true);
	}

	// ---- Lifecycle & Stream Event Hooks ----

	pi.on("session_start", async (_event, ctx) => {
		latestCtx = ctx;
		if (_event.reason === "new" || _event.reason === "resume" || _event.reason === "fork") {
			resetSessionState();
		}
		phase = "idle";
		paintUI(ctx, true);
	});

	pi.on("session_shutdown", async () => {
		stopTicker();
	});

	pi.on("before_provider_request", (event, ctx) => {
		latestCtx = ctx;
		resetTurnState();
		startTicker(ctx);
		paintUI(ctx, true);

		// Ensure llama-server emits per-token timings & prompt progress on local endpoints
		// and omit max_tokens so local Qwen4 is never artificially capped before n_ctx.
		const payload = event.payload;
		if (
			payload &&
			typeof payload === "object" &&
			ctx.model?.api === "openai-completions" &&
			(ctx.model.provider === "local-qwen4" ||
				ctx.model.baseUrl?.includes("127.0.0.1") ||
				ctx.model.baseUrl?.includes("localhost"))
		) {
			const obj = { ...(payload as Record<string, unknown>) };
			obj.timings_per_token = true;
			obj.return_progress = true;
			delete obj.max_tokens;
			delete obj.max_completion_tokens;
			return obj;
		}
	});

	pi.on("provider_stream_event", (event, ctx) => {
		latestCtx = ctx;
		const chunk = event.data as RawStreamChunk | null | undefined;
		if (!chunk || typeof chunk !== "object") return;

		const now = performance.now();

		if (chunk.prompt_progress) {
			lastProgress = chunk.prompt_progress;
			if (phase === "waiting") {
				phase = "prefill";
			}
		}

		if (chunk.timings) {
			lastTimings = chunk.timings;
			if ((chunk.timings.predicted_n ?? 0) > 0) {
				if (firstTokMs === null) firstTokMs = now;
				const lastSample = samples[samples.length - 1];
				const predN = chunk.timings.predicted_n!;
				const dN = chunk.timings.draft_n ?? 0;
				const dA = chunk.timings.draft_n_accepted ?? 0;
				if (!lastSample || predN > lastSample.tokens) {
					samples.push({ ts: now, tokens: predN, draftN: dN, draftAcc: dA });
				}
			}
		}

		const delta = chunk.choices?.[0]?.delta;
		if (delta) {
			const hasReasoning =
				(typeof delta.reasoning_content === "string" && delta.reasoning_content.length > 0) ||
				(typeof delta.reasoning === "string" && delta.reasoning.length > 0);
			const hasContent = typeof delta.content === "string" && delta.content.length > 0;
			const hasTool = Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0;

			if (hasReasoning || hasContent || hasTool) {
				if (firstTokMs === null) firstTokMs = now;
			}

			if (hasTool) {
				phase = "toolcall";
				const name = delta.tool_calls?.[0]?.function?.name ?? delta.tool_calls?.[0]?.custom?.name;
				if (name) activeToolName = name;
			} else if (hasReasoning) {
				phase = "thinking";
			} else if (hasContent) {
				phase = "writing";
			}
		}

		recordRampIfDue(now);
		paintUI(ctx, false);
	});

	pi.on("message_update", (event, ctx) => {
		latestCtx = ctx;
		const ev = event.assistantMessageEvent;
		if (!ev) return;

		const now = performance.now();
		if (ev.type === "thinking_delta" || ev.type === "text_delta" || ev.type === "toolcall_delta") {
			if (firstTokMs === null) firstTokMs = now;
			const inc = estimateDeltaTokens(ev.delta ?? "");
			estTokens += inc;

			if (ev.type === "thinking_delta") phase = "thinking";
			else if (ev.type === "text_delta") phase = "writing";
			else if (ev.type === "toolcall_delta") phase = "toolcall";

			// Only push estimated samples if llama-server isn't providing exact predicted_n
			if (!lastTimings?.predicted_n) {
				samples.push({ ts: now, tokens: estTokens, draftN: 0, draftAcc: 0 });
			}
			recordRampIfDue(now);
			paintUI(ctx, false);
		}
	});

	pi.on("message_end", (event, ctx) => {
		latestCtx = ctx;
		if (event.message.role === "assistant") {
			finalizeTurn(ctx, event.message as AssistantMessage);
		}
	});

	pi.on("tool_execution_start", (event, ctx) => {
		latestCtx = ctx;
		phase = "tool";
		activeToolName = event.toolName;
		toolStartMs = performance.now();
		startTicker(ctx);
		paintUI(ctx, true);
	});

	pi.on("tool_execution_end", (_event, ctx) => {
		latestCtx = ctx;
		if (phase === "tool") {
			phase = "idle";
			if (ctx.hasUI) ctx.ui.setWorkingMessage();
			paintUI(ctx, true);
		}
	});

	pi.on("agent_settled", (_event, ctx) => {
		latestCtx = ctx;
		stopTicker();
		phase = "idle";
		if (ctx.hasUI) ctx.ui.setWorkingMessage();
		paintUI(ctx, true);
	});

	// ---- Slash Command: /perf ----

	pi.registerCommand("perf", {
		description: "Show live token performance & hardware telemetry (/perf [widget|hw|reset])",
		handler: async (args, ctx) => {
			latestCtx = ctx;
			const sub = args.trim().toLowerCase();

			if (sub === "reset") {
				resetSessionState();
				paintUI(ctx, true);
				ctx.ui.notify("Token performance stats reset.", "info");
				return;
			}

			if (sub === "widget") {
				showWidget = !showWidget;
				if (!showWidget) {
					ctx.ui.setWidget("token-perf", undefined);
					ctx.ui.notify("Live sparkline widget hidden.", "info");
				} else {
					paintUI(ctx, true);
					ctx.ui.notify("Live sparkline widget enabled.", "info");
				}
				return;
			}

			if (sub === "hw") {
				showHw = !showHw;
				paintUI(ctx, true);
				ctx.ui.notify(`Hardware readout ${showHw ? "enabled" : "hidden"}.`, "info");
				return;
			}

			const hw = readHardware(performance.now());
			const lines: string[] = [];

			if (lastTurn) {
				lines.push(
					`Last turn (#${lastTurn.turnNum}${lastTurn.exactServer ? ", server timings" : ", client est"}):`,
					`  Decode:  ${lastTurn.avgTps.toFixed(1)} tok/s avg · ${lastTurn.peakTps.toFixed(1)} peak · ${lastTurn.msPerTok.toFixed(1)} ms/tok · ${lastTurn.outputTokens} tok`,
				);
				if (lastTurn.avgStepsPerSec > 0) {
					lines.push(
						`  Steps:   ${lastTurn.avgStepsPerSec.toFixed(1)} steps/s avg · ${lastTurn.msPerStep.toFixed(1)} ms/step · ${lastTurn.steps} steps`,
					);
				}
				if (lastTurn.draftN > 0) {
					const pct = (100 * lastTurn.draftAcc) / lastTurn.draftN;
					lines.push(
						`  MTP:     ${pct.toFixed(1)}% accepted (${lastTurn.draftAcc}/${lastTurn.draftN}) · ${lastTurn.tokPerStep.toFixed(2)} tok/step`,
					);
				}
				if (lastTurn.ramp.length > 0) {
					const rampStr = lastTurn.ramp
						.map((m) => {
							const stBit = m.stepsPerSec > 0 ? `/${m.stepsPerSec.toFixed(0)}st` : "";
							const hwBit = m.pstate ? ` [${m.pstate} ${m.smMhz ?? 0}MHz/${m.cpuMhz ?? 0}MHz]` : "";
							return `${m.label}: ${m.tps.toFixed(0)}t${stBit}${hwBit}`;
						})
						.join(" → ");
					lines.push(`  Ramp:    ${rampStr}`);
				}
				if (lastTurn.ttftMs !== null || lastTurn.promptNew > 0 || lastTurn.promptCache > 0) {
					const totalP = lastTurn.promptNew + lastTurn.promptCache;
					const cachePct = totalP > 0 ? Math.round((100 * lastTurn.promptCache) / totalP) : 0;
					lines.push(
						`  Prefill: ttft ${lastTurn.ttftMs !== null ? fmtMs(lastTurn.ttftMs) : "?"} · ${Math.round(lastTurn.promptTps)} tok/s · ${lastTurn.promptNew} new + ${lastTurn.promptCache} cached (${cachePct}%)`,
					);
				}

				const sessAvgTps = sessGenMs > 0 ? (sessGenTokens * 1000) / sessGenMs : 0;
				const sessAvgSteps = sessGenMs > 0 && sessGenSteps > 0 ? (sessGenSteps * 1000) / sessGenMs : 0;
				const sessSpecPct = sessDraftN > 0 ? (100 * sessDraftAcc) / sessDraftN : null;
				const sessPromptTotal = sessPromptNew + sessPromptCache;
				const sessCachePct = sessPromptTotal > 0 ? (100 * sessPromptCache) / sessPromptTotal : null;
				lines.push(
					`Session (${history.length} recent / ${turnCounter} total turns):`,
					`  Decode:  ${sessAvgTps.toFixed(1)} tok/s avg · ${sessPeakTps.toFixed(1)} peak${sessAvgSteps > 0 ? ` · ${sessAvgSteps.toFixed(1)} steps/s (${(1000 / sessAvgSteps).toFixed(1)}ms/st)` : ""} · ${fmtTok(sessGenTokens)} gen tok`,
				);
				if (sessSpecPct !== null) {
					lines.push(`  MTP:     ${sessSpecPct.toFixed(1)}% accepted (${sessDraftAcc}/${sessDraftN})`);
				}
				if (sessCachePct !== null) {
					lines.push(`  Cache:   ${sessCachePct.toFixed(1)}% hit (${fmtTok(sessPromptCache)}/${fmtTok(sessPromptTotal)} prompt tok)`);
				}
			} else {
				lines.push("No completed turns yet.");
			}

			if (hw) {
				const g = hw.gpu;
				const c = hw.cpu;
				if (g) {
					const thr = (g.throttle ?? []).filter((t) => t !== "gpu_idle" && t !== "display_clock");
					lines.push(
						`Hardware (live):`,
						`  GPU:     ${g.pstate} ${g.sm_mhz}/${g.mem_mhz} MHz · ${g.power_w}W · ${g.temp_c}°C · ${g.util_pct}% util · VRAM ${g.vram_used_mib}/${g.vram_total_mib} MiB${thr.length ? ` · THROTTLE[${thr.join(",")}]` : ""}`,
					);
				}
				if (c) {
					const fans = c.fans_rpm?.length ? ` · fans ${c.fans_rpm.join("/")} RPM` : "";
					lines.push(
						`  CPU:     ${c.avg_mhz ?? 0} MHz (${c.min_mhz ?? 0}-${c.max_mhz ?? 0}) · ${c.temp_c ?? "?"}°C · ${c.gov}/${c.epp}${fans} · AC ${c.ac_online ? "on" : "off"}`,
					);
				}
			} else {
				lines.push("Hardware: collector offline (run ./framechat/telemetry.py --daemon)");
			}

			lines.push("Tips: /perf widget (sparkline), /perf hw (toggle GPU/CPU bar), /perf reset");
			ctx.ui.notify(lines.join("\n"), "info");
		},
	});
}
