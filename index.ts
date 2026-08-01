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
} from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth, type EditorTheme, type TUI } from "@earendil-works/pi-tui";

// ---- shimmer parameters (aligned with crush's internal/ui/anim) ----
const FPS = 20; // frames per second
const SHIMMER_WIDTH = 10; // cycling character count (crush default: 10, assistant messages use 15)
const SHIMMER_CHARS = "0123456789abcdefABCDEF~!@#$£€%^&*()+=_";
const BIRTH_SPREAD_MS = 1000; // max delay for staggered character entrance
const CHAR_FLIP_PROB = 0.15; // per-frame random replacement probability per character

// Gradient colors (crush defaults to red→blue; here a calmer cyan→magenta).
// Change these two hex values to restyle.
const GRAD_A: [number, number, number] = [0x5f, 0xd7, 0xff]; // #5fd7ff
const GRAD_B: [number, number, number] = [0xff, 0x5f, 0x87]; // #ff5f87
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
function shimmerFrame(chars: string[], phase: number, gradA: [number, number, number] = GRAD_A, gradB: [number, number, number] = GRAD_B): string {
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
	let stateText: string | undefined; // Thinking / Streaming / Running tools
	let glitchedText = ""; // current glitched state text (refreshed on an interval, not per frame)
	let glitchSourceText: string | undefined;
	let lastGlitchAt = 0;
	let presetName: string | undefined; // preset name broadcast by pi-spark's presets feature
	let activeTui: TUI | undefined;
	let unsubscribePreset: (() => void) | undefined;
	const runningToolCallIds = new Set<string>();

	function requestRender() {
		activeTui?.requestRender();
	}

	function startWorking() {
		if (interval) return;
		working = true;
		animStart = Date.now();
		phase = 0;
		chars = Array.from({ length: SHIMMER_WIDTH }, randomChar);
		birthTimes = chars.map(() => Math.random() * BIRTH_SPREAD_MS);
		interval = setInterval(() => {
			phase = (phase + GRAD_SPEED) % 1;
			// randomly replace some characters each frame (crush's cycling chars effect)
			for (let i = 0; i < chars.length; i++) {
				if (Math.random() < CHAR_FLIP_PROB) chars[i] = randomChar();
			}
			requestRender();
		}, 1000 / FPS);
		requestRender();
	}

	function stopWorking() {
		working = false;
		if (interval) {
			clearInterval(interval);
			interval = null;
		}
		requestRender();
	}

	function randomCharGlitch(text: string): string {
		return [...text].map((c) => (c !== " " && Math.random() < GLITCH_PROB ? randomChar() : c)).join("");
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

			// Left: timer + gradient-jumping state text; random shimmer strip when no state text
			const leftParts: string[] = [];
			if (working && runStart !== null) {
				// Static gradient: same palette as the state text but not flowing, keeping visual hierarchy
				leftParts.push(gradientText(formatClock(Date.now() - runStart), 0));
			}
			if (working) {
				if (stateText) {
					leftParts.push(gradientText(getGlitchedText(stateText), phase));
				} else {
					// staggered entrance: characters whose birth time has not arrived render as '.'
					const elapsed = Date.now() - animStart;
					const visible = chars.map((c, i) => (birthTimes[i]! <= elapsed ? c : "."));
					leftParts.push(shimmerFrame(visible, phase));
				}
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
		stateText = undefined;
		presetName = undefined;
		runningToolCallIds.clear();
		stopWorking();

		// The border takes over the working indicator; hide the built-in working line
		ctx.ui.setWorkingVisible(false);
		ctx.ui.setEditorComponent((tui, theme, keybindings) => new ShimmerEditor(tui, theme, keybindings, ctx));

		// Interop with pi-spark's presets feature: show the preset name before the model
		unsubscribePreset = pi.events.on("preset:change", (data) => {
			presetName = typeof data === "string" && data.length > 0 ? data : undefined;
			requestRender();
		});
	});

	pi.on("agent_start", async () => {
		runningToolCallIds.clear();
		stateText = undefined;
		if (runStart === null) runStart = Date.now();
		startWorking();
	});

	pi.on("message_update", async (event) => {
		if (!working || runningToolCallIds.size > 0) return;
		switch (event.assistantMessageEvent.type) {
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
		requestRender();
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
			ctx.ui.notify(`Worked for ${formatElapsed(lastMs)}`, "info");
		}
	});

	pi.on("session_shutdown", async () => {
		stopWorking();
		activeTui = undefined;
		unsubscribePreset?.();
		unsubscribePreset = undefined;
	});
}
