/**
 * Shimmer Status Extension
 *
 * Crush (charmbracelet/crush) 风格的工作状态指示：编辑器上边框左侧渲染一段
 * 「随机字符 + 渐变色彩循环」的 shimmer 动画，右侧显示 preset/provider/model:thinking。
 *
 *   左侧：▓░▒ shimmer 字符流 + 工作状态 + 计时（工作时显示）
 *   右侧：preset · provider/model:thinking
 *
 * 与 elapsed-timer / pi-spark editor 功能冲突（同为 setEditorComponent 单例槽位）：
 *   - spark.json 保持 "editor": false
 *   - 不要与 elapsed-timer.ts 同时启用
 *
 * Commands:
 *   /shimmer        查看当前状态
 *   /shimmer on     显示 shimmer（默认）
 *   /shimmer off    隐藏 shimmer 与计时（保留工作状态文字）
 */

import {
	CustomEditor,
	type ExtensionAPI,
	type ExtensionContext,
	type KeybindingsManager,
} from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth, type EditorTheme, type TUI } from "@earendil-works/pi-tui";

// ---- shimmer 参数（对齐 crush 的 internal/ui/anim） ----
const FPS_MS = 50; // 20 fps
const SHIMMER_WIDTH = 10; // 滚动字符数（crush 默认 10，assistant 消息用 15）
const SHIMMER_CHARS = "0123456789abcdefABCDEF~!@#$£€%^&*()+=_";
const BIRTH_SPREAD_MS = 1000; // 字符错峰出现的最大延迟（staggered entrance）
const CHAR_FLIP_PROB = 0.15; // 每帧每个字符的随机替换概率

// 渐变色（crush 默认红→蓝，这里用更中性的青→品红；改这两个 hex 即可换配色）
const GRAD_A: [number, number, number] = [0x5f, 0xd7, 0xff]; // #5fd7ff
const GRAD_B: [number, number, number] = [0xff, 0x5f, 0x87]; // #ff5f87
const GRAD_SPEED = 0.04; // 每帧渐变相位推进量
const GLITCH_PROB = 0.08; // 状态文字中变为随机符号的字母比例（5%-10% 取 8%）
const GLITCH_INTERVAL_MS = 200; // glitch 字符的最短停留时间，避免闪烁过快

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

/** 生成一帧 shimmer：每个字符按（位置 + 相位）取渐变颜色 */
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

/** 状态文字的渐变跳跃：逐字上渐变波，随相位流动 */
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

// 同官方示例 border-status-editor.ts：左/右文本 + ─ 填充的边框行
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
	let shimmerEnabled = true;
	let working = false;
	let interval: ReturnType<typeof setInterval> | null = null;
	let phase = 0;
	let chars: string[] = [];
	let birthTimes: number[] = [];
	let animStart = 0;
	let runStart: number | null = null;
	let stateText: string | undefined; // Thinking / Streaming / Running tools
	let glitchedText = ""; // 当前 glitch 后的状态文字（定时刷新，避免每帧闪烁）
	let glitchSourceText: string | undefined;
	let lastGlitchAt = 0;
	let presetName: string | undefined; // pi-spark presets 广播的 preset 名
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
			// 每帧随机替换部分字符（crush 的 cycling chars 效果）
			for (let i = 0; i < chars.length; i++) {
				if (Math.random() < CHAR_FLIP_PROB) chars[i] = randomChar();
			}
			requestRender();
		}, FPS_MS);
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

	/** glitch 结果缓存 GLITCH_INTERVAL_MS 毫秒，状态文字变化时立即重算 */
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

			// 左侧：计时 + 状态文字渐变跳跃；无状态文字时用随机字符流
			const leftParts: string[] = [];
			if (working && shimmerEnabled && runStart !== null) {
				// 静态渐变：与状态文字同色系但不流动，保持视觉层级
				leftParts.push(gradientText(formatClock(Date.now() - runStart), 0));
			}
			if (working && shimmerEnabled) {
				if (stateText) {
					leftParts.push(gradientText(getGlitchedText(stateText), phase));
				} else {
					// staggered entrance：出生时间未到的字符先显示为 '.'
					const elapsed = Date.now() - animStart;
					const visible = chars.map((c, i) => (birthTimes[i]! <= elapsed ? c : "."));
					leftParts.push(shimmerFrame(visible, phase));
				}
			} else if (working && stateText) {
				leftParts.push(theme.fg("dim", stateText));
			}
			const left = leftParts.length > 0 ? ` ${leftParts.join(" ")} ` : "";

			// 右侧：preset · provider/model:thinking（与 pi-spark/elapsed-timer 一致）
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

		// 边框接管工作指示，隐藏内建 working 行
		ctx.ui.setWorkingVisible(false);
		ctx.ui.setEditorComponent((tui, theme, keybindings) => new ShimmerEditor(tui, theme, keybindings, ctx));

		// 兼容 pi-spark 的 presets 功能：preset 名显示在模型名前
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
		if (lastMs !== null && shimmerEnabled && ctx.mode === "tui") {
			ctx.ui.notify(`Worked for ${formatElapsed(lastMs)}`, "info");
		}
	});

	pi.on("session_shutdown", async () => {
		stopWorking();
		activeTui = undefined;
		unsubscribePreset?.();
		unsubscribePreset = undefined;
	});

	pi.registerCommand("shimmer", {
		description: "Toggle the crush-style shimmer indicator: /shimmer [on|off]",
		handler: async (args, ctx) => {
			const next = args.trim().toLowerCase();
			if (!next) {
				ctx.ui.notify(`Shimmer: ${shimmerEnabled ? "on" : "off"}`, "info");
				return;
			}
			if (next !== "on" && next !== "off") {
				ctx.ui.notify("Usage: /shimmer [on|off]", "error");
				return;
			}
			shimmerEnabled = next === "on";
			requestRender();
			ctx.ui.notify(`Shimmer: ${next}`, "info");
		},
	});
}
