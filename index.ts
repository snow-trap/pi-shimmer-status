/**
 * Shimmer Status Extension
 *
 * Crush (charmbracelet/crush)-style working indicator: renders a shimmer
 * animation with random characters and cycling gradient colors on the
 * editor's top border; the right side shows preset/provider/model:thinking.
 *
 *   Left:  shimmer strip / gradient state text + run timer (while working)
 *   Right: preset · provider/model:thinking
 *
 * Conflicts with elapsed-timer / pi-spark's editor feature (all compete for
 * the setEditorComponent singleton slot):
 *   - keep "editor": false in spark.json
 *   - do not enable alongside elapsed-timer.ts
 */

import {
	CustomEditor,
	type ExtensionAPI,
	type ExtensionContext,
	type KeybindingsManager,
	type Theme,
	type ThemeColor,
} from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth, type EditorTheme, type TUI } from "@earendil-works/pi-tui";

// ---- shimmer parameters (aligned with crush's internal/ui/anim) ----
const FPS = 20; // frames per second
const SHIMMER_WIDTH = 10; // cycling character count (crush default: 10, assistant messages use 15)
const SHIMMER_CHARS = "0123456789abcdefABCDEF~!@#$£€%^&*()+=_";
const BIRTH_SPREAD_MS = 1000; // max delay for staggered character entrance
const CHAR_FLIP_PROB = 0.15; // per-frame random replacement probability per character

// ---- gradient color configuration ----
// source: "fixed" always uses gradA/gradB below; "theme" derives endpoints from the active pi theme.
const GRADIENT: {
	source: "theme" | "fixed";
	// Used when source is "fixed", and as fallback when a theme color can't be parsed.
	gradA: [number, number, number];
	gradB: [number, number, number];
	// Theme color tokens for each endpoint, in order of preference (only when source is "theme").
	tokensA: ThemeColor[];
	tokensB: ThemeColor[];
	// Minimum RGB distance between endpoints; below this the gradient looks flat
	// (e.g. themes that map accent and borderAccent to the same color) and the next
	// B candidate is tried. Set to 0 to always honor tokensB[0].
	minDistance: number;
} = {
	source: "fixed",
	gradA: [0x5f, 0xd7, 0xff], // #5fd7ff
	gradB: [0xff, 0x5f, 0x87], // #ff5f87
	tokensA: ["accent"],
	tokensB: ["borderAccent", "syntaxFunction", "mdCode", "syntaxKeyword", "thinkingHigh", "warning"],
	minDistance: 80,
};

function rgbDistance(a: Rgb, b: Rgb): number {
	return Math.sqrt((a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2 + (a[2] - b[2]) ** 2);
}

// xterm 256-color palette (indices 16-231: 6x6x6 cube; 232-255: grayscale ramp)
const CUBE_STEPS = [0, 95, 135, 175, 215, 255];
function color256ToRgb(n: number): [number, number, number] | undefined {
	if (n < 16) return undefined; // system colors depend on the terminal palette
	if (n <= 231) {
		const i = n - 16;
		return [CUBE_STEPS[Math.floor(i / 36)]!, CUBE_STEPS[Math.floor((i % 36) / 6)]!, CUBE_STEPS[i % 6]!];
	}
	const v = 8 + (n - 232) * 10;
	return [v, v, v];
}

/** Parse a theme fg ANSI sequence (truecolor or 256-color) into RGB. */
function themeColorToRgb(theme: Theme, color: ThemeColor): [number, number, number] | undefined {
	let ansi: string;
	try {
		ansi = theme.getFgAnsi(color);
	} catch {
		return undefined;
	}
	let m = /\x1b\[38;2;(\d+);(\d+);(\d+)m/.exec(ansi);
	if (m) return [Number(m[1]), Number(m[2]), Number(m[3])];
	m = /\x1b\[38;5;(\d+)m/.exec(ansi);
	if (m) return color256ToRgb(Number(m[1]));
	return undefined; // e.g. \x1b[39m (terminal default)
}

function firstRgb(theme: Theme, tokens: ThemeColor[]): [number, number, number] | undefined {
	for (const t of tokens) {
		const rgb = themeColorToRgb(theme, t);
		if (rgb) return rgb;
	}
	return undefined;
}

type Rgb = [number, number, number];
let cachedTheme: Theme | undefined;
let cachedGradient: [Rgb, Rgb] | undefined;

/** Gradient endpoints from the current theme (cached per Theme instance, so hot reload / theme switch applies). */
function currentGradient(theme: Theme): [Rgb, Rgb] {
	if (GRADIENT.source === "fixed") return [GRADIENT.gradA, GRADIENT.gradB];
	if (theme !== cachedTheme || !cachedGradient) {
		cachedTheme = theme;
		const a = firstRgb(theme, GRADIENT.tokensA) ?? GRADIENT.gradA;
		let b: Rgb | undefined;
		for (const token of GRADIENT.tokensB) {
			const rgb = themeColorToRgb(theme, token);
			if (rgb && rgbDistance(a, rgb) >= GRADIENT.minDistance) {
				b = rgb;
				break;
			}
		}
		cachedGradient = [a, b ?? GRADIENT.gradB];
	}
	return cachedGradient;
}
const GRAD_SPEED = 0.04; // gradient phase advance per frame
const GLITCH_PROB = 0.08; // fraction of state-text letters glitched into random symbols
const GLITCH_INTERVAL_MS = 100; // minimum time a glitch stays, to avoid flickering too fast

function lerpChannel(a: number, b: number, t: number): number {
	return Math.round(a + (b - a) * t);
}

function ansiFg(rgb: [number, number, number]): string {
	return `\x1b[38;2;${rgb[0]};${rgb[1]};${rgb[2]}m`;
}
const ANSI_RESET_FG = "\x1b[39m";

function randomChar(): string {
	return SHIMMER_CHARS[Math.floor(Math.random() * SHIMMER_CHARS.length)]!;
}

/** Build one shimmer frame: each character takes a gradient color by (position + phase). */
function shimmerFrame(chars: string[], phase: number, gradA: [number, number, number] = GRADIENT.gradA, gradB: [number, number, number] = GRADIENT.gradB): string {
	const parts: string[] = [];
	for (let i = 0; i < chars.length; i++) {
		const t = (i / chars.length + phase) % 1;
		parts.push(`${ansiFg(gradientColor(t, gradA, gradB))}${chars[i]}`);
	}
	return parts.join("") + ANSI_RESET_FG;
}

function gradientColor(t: number, gradA: [number, number, number], gradB: [number, number, number]): [number, number, number] {
	return [
		lerpChannel(gradA[0], gradB[0], t),
		lerpChannel(gradA[1], gradB[1], t),
		lerpChannel(gradA[2], gradB[2], t),
	];
}

/** Gradient-jumping state text: per-character gradient wave flowing with the phase. */
function gradientText(text: string, phase: number, gradA?: [number, number, number], gradB?: [number, number, number]): string {
	return shimmerFrame([...text], phase, gradA, gradB);
}

function formatClock(ms: number): string {
	const totalSeconds = Math.floor(ms / 1000);
	const hours = Math.floor(totalSeconds / 3600);
	const minutes = String(Math.floor((totalSeconds % 3600) / 60)).padStart(2, "0");
	const seconds = String(totalSeconds % 60).padStart(2, "0");
	return hours > 0 ? `${hours}:${minutes}:${seconds}` : `${minutes}:${seconds}`;
}

function formatElapsed(ms: number): string {
	const totalSeconds = Math.floor(ms / 1000);
	const hours = Math.floor(totalSeconds / 3600);
	const minutes = Math.floor((totalSeconds % 3600) / 60);
	const seconds = totalSeconds % 60;
	if (hours > 0) return `${hours}h ${minutes}m ${seconds}s`;
	if (minutes > 0) return `${minutes}m ${seconds}s`;
	return `${seconds}s`;
}

// Same as the official border-status-editor.ts example: left/right text with ─ fill
function fitBorder(
	left: string,
	right: string,
	width: number,
	border: (text: string) => string,
	fill: (text: string) => string = border,
): string {
	if (width <= 0) return "";
	if (width === 1) return border("─");

	let leftText = left;
	let rightText = right;
	const fixedWidth = 2;
	const minimumGap = 3;

	while (
		fixedWidth + visibleWidth(leftText) + visibleWidth(rightText) + minimumGap > width &&
		visibleWidth(rightText) > 0
	) {
		rightText = truncateToWidth(rightText, Math.max(0, visibleWidth(rightText) - 1), "");
	}
	while (
		fixedWidth + visibleWidth(leftText) + visibleWidth(rightText) + minimumGap > width &&
		visibleWidth(leftText) > 0
	) {
		leftText = truncateToWidth(leftText, Math.max(0, visibleWidth(leftText) - 1), "");
	}

	const gapWidth = Math.max(0, width - fixedWidth - visibleWidth(leftText) - visibleWidth(rightText));
	return `${border("─")}${leftText}${fill("─".repeat(gapWidth))}${rightText}${border("─")}`;
}

export default function (pi: ExtensionAPI) {
	let working = false;
	let interval: ReturnType<typeof setInterval> | null = null;
	let phase = 0;
	let chars: string[] = [];
	let birthTimes: number[] = [];
	let animStart = 0;
	let runStart: number | null = null;
	let requestStart: number | undefined;
	let firstDelta: number | undefined;
	let ttftMs: number | undefined;
	let totalOutputTokens = 0;
	let totalStreamMs = 0;
	let stateText: string | undefined; // Thinking / Streaming / Running tools
	let glitchedText = ""; // current glitched state text (refreshed on an interval, not per frame)
	let glitchSourceText: string | undefined;
	let lastGlitchAt = 0;
	// Background work reported by other extensions (rex-panes subagents and jobs)
	let rexStatus: string | undefined;
	let rexGlitchedText = "";
	let rexGlitchSourceText: string | undefined;
	let rexLastGlitchAt = 0;
	let unsubscribeRex: (() => void) | undefined;
	let presetName: string | undefined; // preset name broadcast by pi-spark's presets feature
	let activeTui: TUI | undefined;
	let unsubscribePreset: (() => void) | undefined;
	const runningToolCallIds = new Set<string>();

	function requestRender() {
		activeTui?.requestRender();
	}

	function startTicking() {
		if (interval) return;
		interval = setInterval(() => {
			phase = (phase + GRAD_SPEED) % 1;
			// randomly replace some characters each frame (crush's cycling chars effect)
			for (let i = 0; i < chars.length; i++) {
				if (Math.random() < CHAR_FLIP_PROB) chars[i] = randomChar();
			}
			requestRender();
		}, 1000 / FPS);
		interval.unref?.();
		requestRender();
	}

	function stopTicking() {
		if (!interval) return;
		clearInterval(interval);
		interval = null;
		requestRender();
	}

	/** The border animates while the agent works or while background work is alive. */
	function syncTicking() {
		if (working || rexStatus) startTicking();
		else stopTicking();
	}

	function startWorking() {
		working = true;
		animStart = Date.now();
		phase = 0;
		chars = Array.from({ length: SHIMMER_WIDTH }, randomChar);
		birthTimes = chars.map(() => Math.random() * BIRTH_SPREAD_MS);
		syncTicking();
	}

	function stopWorking() {
		working = false;
		syncTicking();
	}

	/** Only letters and digits glitch: markers such as "◆" stay readable. */
	function randomCharGlitch(text: string): string {
		return [...text]
			.map((c) => (/[\p{L}\p{N}]/u.test(c) && Math.random() < GLITCH_PROB ? randomChar() : c))
			.join("");
	}

	/** Cache glitch results for GLITCH_INTERVAL_MS; recompute immediately when the state text changes. */
	function getGlitchedText(text: string): string {
		const now = Date.now();
		if (text !== glitchSourceText || now - lastGlitchAt >= GLITCH_INTERVAL_MS) {
			glitchSourceText = text;
			glitchedText = randomCharGlitch(text);
			lastGlitchAt = now;
		}
		return glitchedText;
	}

	/** Same effect for the background-work line, with its own cache slot. */
	function getGlitchedRexText(text: string): string {
		const now = Date.now();
		if (text !== rexGlitchSourceText || now - rexLastGlitchAt >= GLITCH_INTERVAL_MS) {
			rexGlitchSourceText = text;
			rexGlitchedText = randomCharGlitch(text);
			rexLastGlitchAt = now;
		}
		return rexGlitchedText;
	}

	class ShimmerEditor extends CustomEditor {
		private ctx: ExtensionContext;

		constructor(tui: TUI, theme: EditorTheme, keybindings: KeybindingsManager, ctx: ExtensionContext) {
			super(tui, theme, keybindings);
			this.ctx = ctx;
			activeTui = tui;
		}

		render(width: number): string[] {
			const lines = super.render(width);
			if (lines.length < 2) return lines;

			const theme = this.ctx.ui.theme;
			const [gradA, gradB] = currentGradient(theme);

			// Left: timer + gradient-jumping state text; random shimmer strip when no state text
			const leftParts: string[] = [];
			if (working && runStart !== null) {
				// Static gradient: same palette as the state text but not flowing, keeping visual hierarchy
				leftParts.push(gradientText(formatClock(Date.now() - runStart), 0, gradA, gradB));
			}
			if (working) {
				if (stateText) {
					leftParts.push(gradientText(getGlitchedText(stateText), phase, gradA, gradB));
				} else {
					// staggered entrance: characters whose birth time has not arrived render as '.'
					const elapsed = Date.now() - animStart;
					const visible = chars.map((c, i) => (birthTimes[i]! <= elapsed ? c : "."));
					leftParts.push(shimmerFrame(visible, phase, gradA, gradB));
				}
			}
			if (rexStatus) {
				leftParts.push(gradientText(getGlitchedRexText(`◆ ${rexStatus}`), phase, gradA, gradB));
			}
			const left = leftParts.length > 0 ? ` ${leftParts.join(" ")} ` : "";

			// Right: preset · provider/model:thinking (same as pi-spark/elapsed-timer)
			const model = this.ctx.model
				? `${this.ctx.model.provider}/${this.ctx.model.id}:${pi.getThinkingLevel()}`
				: "no-model";
			const right = ` ${theme.fg("dim", [presetName ? theme.bold(presetName) : "", model].filter(Boolean).join(" · "))} `;

			lines[0] = fitBorder(left, right, width, (text) => this.borderColor(text));
			return lines;
		}
	}

	pi.on("session_start", async (_event, ctx) => {
		if (ctx.mode !== "tui") return;

		runStart = null;
		requestStart = firstDelta = ttftMs = undefined;
		totalOutputTokens = 0;
		totalStreamMs = 0;
		stateText = undefined;
		presetName = undefined;
		rexStatus = undefined;
		runningToolCallIds.clear();
		stopWorking();

		// The border takes over the working indicator; hide the built-in working line
		ctx.ui.setWorkingVisible(false);
		ctx.ui.setEditorComponent((tui, theme, keybindings) => new ShimmerEditor(tui, theme, keybindings, ctx));

		// Interop with pi-spark's presets feature: show the preset name before the model
		unsubscribePreset?.();
		unsubscribePreset = pi.events.on("preset:change", (data) => {
			presetName = typeof data === "string" && data.length > 0 ? data : undefined;
			requestRender();
		});

		// rex-panes publishes what is running in the background; it animates here
		// even while the agent itself is idle.
		unsubscribeRex?.();
		unsubscribeRex = pi.events.on("rex:status", (data) => {
			rexStatus = typeof data === "string" && data.length > 0 ? data : undefined;
			syncTicking();
			requestRender();
		});
	});

	pi.on("agent_start", async () => {
		runningToolCallIds.clear();
		stateText = undefined;
		if (runStart === null) {
			runStart = Date.now();
			ttftMs = undefined;
			totalOutputTokens = 0;
			totalStreamMs = 0;
		}
		startWorking();
	});

	function startRequest() {
		requestStart = performance.now();
		firstDelta = undefined;
	}

	// Fall back to turn start for providers without a request hook.
	pi.on("turn_start", startRequest);
	pi.on("before_provider_request", startRequest);

	pi.on("message_end", ({ message }) => {
		if (message.role !== "assistant" || firstDelta === undefined) return;
		const ms = performance.now() - firstDelta;
		if (message.usage.output > 0 && ms > 0) {
			totalOutputTokens += message.usage.output;
			totalStreamMs += ms;
		}
	});

	pi.on("message_update", async (event) => {
		const chunk = event.assistantMessageEvent;
		if (firstDelta === undefined && (chunk.type === "thinking_delta" || chunk.type === "text_delta" || chunk.type === "toolcall_delta") && chunk.delta.length > 0) {
			firstDelta = performance.now();
			if (ttftMs === undefined && requestStart !== undefined) {
				ttftMs = firstDelta - requestStart;
			}
		}
		if (!working || runningToolCallIds.size > 0) return;
		const prevStateText = stateText;
		switch (chunk.type) {
			case "thinking_start":
			case "thinking_delta":
			case "thinking_end":
				stateText = "Thinking";
				break;
			case "text_start":
			case "text_delta":
			case "text_end":
				stateText = "Streaming";
				break;
			case "toolcall_start":
			case "toolcall_delta":
			case "toolcall_end":
				stateText = "Running tools";
				break;
			default:
				stateText = undefined;
		}
		if (stateText !== prevStateText) requestRender();
	});

	pi.on("tool_execution_start", async (event) => {
		runningToolCallIds.add(event.toolCallId);
		stateText = "Running tools";
		requestRender();
	});

	pi.on("tool_call", async (event) => {
		runningToolCallIds.add(event.toolCallId);
		stateText = "Running tools";
		requestRender();
	});

	pi.on("tool_execution_end", async (event) => {
		runningToolCallIds.delete(event.toolCallId);
		stateText = runningToolCallIds.size > 0 ? "Running tools" : undefined;
		requestRender();
	});

	pi.on("agent_end", async () => {
		runningToolCallIds.clear();
		stateText = undefined;
		requestRender();
	});

	pi.on("agent_settled", async (_event, ctx) => {
		runningToolCallIds.clear();
		stateText = undefined;
		let lastMs: number | null = null;
		if (runStart !== null) {
			lastMs = Date.now() - runStart;
			runStart = null;
		}
		stopWorking();
		if (lastMs !== null && ctx.mode === "tui") {
			const parts = [`Worked for ${formatElapsed(lastMs)}`];
			if (ttftMs !== undefined) {
				parts.push(`TTFT ${(ttftMs / 1000).toFixed(2)}s`);
			}
			if (totalStreamMs > 0 && totalOutputTokens > 0) {
				parts.push(`TPS ${(totalOutputTokens / (totalStreamMs / 1000)).toFixed(1)}`);
			}
			ctx.ui.notify(parts.join(" · "), "info");
		}
		requestStart = firstDelta = ttftMs = undefined;
		totalOutputTokens = 0;
		totalStreamMs = 0;
	});

	pi.on("session_shutdown", async () => {
		// Clear the background line first: stopWorking() re-evaluates the ticking
		// condition, which would keep the interval of a dead module alive.
		rexStatus = undefined;
		stopWorking();
		stopTicking();
		activeTui = undefined;
		unsubscribePreset?.();
		unsubscribePreset = undefined;
		unsubscribeRex?.();
		unsubscribeRex = undefined;
	});
}
