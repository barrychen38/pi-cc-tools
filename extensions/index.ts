import { existsSync, readFileSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import type { ExtensionAPI, ExtensionContext, Theme, ToolRenderers } from "@earendil-works/pi-coding-agent";
import {
	AssistantMessageComponent,
	CustomEditor,
	generateDiffString,
	InteractiveMode,
	keyText,
	renderDiff,
	ToolExecutionComponent,
} from "@earendil-works/pi-coding-agent";
import {
	getCapabilities,
	sliceByColumn,
	Spacer,
	Text,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
	type Component,
} from "@earendil-works/pi-tui";

type TextBlock = { type: string; text?: string };
type TextResult = { content: readonly TextBlock[]; details?: unknown };
type RenderContext = {
	cwd: string;
	isPartial: boolean;
	isError: boolean;
	executionStarted?: boolean;
	args?: unknown;
	toolCallId?: string;
	invalidate?: () => void;
	lastComponent?: Component;
	state?: Record<PropertyKey, unknown>;
	durationMs?: number;
	expanded?: boolean;
	showImages?: boolean;
};

type ShellRenderState = {
	startedAt?: number;
	endedAt?: number;
	interval?: NodeJS.Timeout;
	durationMs?: number;
	lastPartialContent?: readonly TextBlock[];
	lastPartialDetails?: unknown;
	lastPartialShowImages?: boolean;
	lastPartialTheme?: Theme;
};

type SettingsFile = {
	toolBackground?: "default" | "transparent" | "outlines" | "border";
	expandedPreviewMaxLines?: number;
};

type WriteSnapshot = {
	existed: boolean;
	content: string;
	tooLarge?: boolean;
};

const EMPTY_TEXT = "";
const DEFAULT_EXPANDED_LINES = 2_000;
const COLLAPSED_PREVIEW_LINES = 3;
const THINKING_TEXT_TRUECOLOR = "\x1b[38;2;165;173;203m";
const THINKING_TEXT_256COLOR = "\x1b[38;5;146m";
const GENERIC_RENDERER_PATCH = Symbol.for("pi-cc-tools:minimal-renderer");
const FIRST_MESSAGE_SPACER_PATCH = Symbol.for("pi-cc-tools:first-message-spacer");
const PROMPT_FRAME = Symbol.for("pi-cc-tools:prompt-frame");
const THINKING_PATCH = Symbol.for("pi-cc-tools:thinking-patch");
const THINKING_PATCH_VERSION = 3;
const THINKING_RUNTIME = Symbol.for("pi-cc-tools:thinking-runtime");
const GENERIC_RENDERER_PATCH_VERSION = 6;

const MAX_LINE_DIFF_CELLS = 250_000;
const MAX_WRITE_DIFF_BYTES = 512_000;
const LIVE_TAIL_WINDOW_CHARS = 16_384;
const MAX_PENDING_WRITE_SNAPSHOTS = 64;

// Matches any control byte except \n (0x0a), \t (0x09), or a complete SGR sequence \x1b[0-9;:]*m.
// When false, safeResultText() is mathematically guaranteed to be a no-op.
const UNSAFE_NON_SGR_CHECK = /\x1b(?!\[[0-9;:]*m)|[\x00-\x08\x0b-\x1a\x1c-\x1f\x7f-\x9f]/;
const ANY_CONTROL_CHECK = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/;
const STRING_CONTROL_INTRODUCER = /\x1b[\]P_X^]|[\x90\x98\x9d\x9e\x9f]/;
const TERMINAL_CONTROL_PATTERN =
	/(?:\x1b\]|\x9d)[^\x07\x1b\x9c]*(?:\x07|\x1b\\|\x9c|$)|(?:\x1b[P_X^]|[\x90\x98\x9e\x9f])[^\x1b\x9c]*(?:\x1b\\|\x9c|$)|(?:\x1b\[|\x9b)[0-?]*[ -/]*(?:[@-~]|$)|\x1b[ -/]*(?:[0-~]|$)|[\x00-\x08\x0b-\x1f\x7f-\x9f]/g;
const SAFE_SGR_PATTERN = /^\x1b\[[0-9;:]*m$/;

type ThinkingRuntime = {
	theme?: Theme;
	getTheme?: () => Theme | undefined;
	labels?: WeakMap<object, ThinkingLabel>;
	colorWrappers?: WeakMap<Component, ThinkingColor>;
};

// Prototype patches outlive an extension module on /reload. Shared runtime
// state lives on the prototype so reloaded modules stay connected cleanly.
const assistantPrototype = AssistantMessageComponent.prototype as unknown as Record<PropertyKey, unknown>;
const thinkingRuntime = (assistantPrototype[THINKING_RUNTIME] ??= {}) as ThinkingRuntime;
thinkingRuntime.labels ??= new WeakMap<object, ThinkingLabel>();
thinkingRuntime.colorWrappers ??= new WeakMap<Component, ThinkingColor>();

function resolveThinkingTheme(): Theme | undefined {
	try {
		const live = thinkingRuntime.getTheme?.();
		if (live) {
			thinkingRuntime.theme = live;
			return live;
		}
	} catch {
		// Stale UI context during /reload or session replacement: fall back safely.
	}
	return thinkingRuntime.theme;
}

type AssistantUpdateMethod = (this: {
	hideThinkingBlock?: boolean;
	hiddenThinkingLabel?: string;
	outputPad?: number;
	isStreaming?: boolean;
	contentContainer?: { children: Component[] };
}, message: Record<string, unknown>, ...rest: unknown[]) => unknown;

interface ThinkingPatchState {
	version: number;
	originalUpdateContent: AssistantUpdateMethod;
	wrappedUpdateContent: AssistantUpdateMethod;
}

function isThinkingPatchState(value: unknown): value is ThinkingPatchState {
	if (typeof value !== "object" || value === null) return false;
	const state = value as Partial<ThinkingPatchState>;
	return (
		typeof state.version === "number" &&
		typeof state.originalUpdateContent === "function" &&
		typeof state.wrappedUpdateContent === "function"
	);
}

function patchAssistantThinking(): void {
	const proto = AssistantMessageComponent.prototype as unknown as Record<PropertyKey, unknown>;
	const previous = proto[THINKING_PATCH];
	if (isThinkingPatchState(previous)) {
		if (proto.updateContent !== previous.wrappedUpdateContent || previous.version === THINKING_PATCH_VERSION) return;
		proto.updateContent = previous.originalUpdateContent;
	} else if (previous !== undefined) {
		return;
	}

	const original = proto.updateContent as AssistantUpdateMethod | undefined;
	if (typeof original !== "function") return;

	const initialized = new WeakSet<object>();
	// Ctrl+O uses Pi's expandable-component contract, as tool results do.
	proto.setExpanded = function (this: { setHideThinkingBlock: (hidden: boolean) => void }, expanded: boolean) {
		this.setHideThinkingBlock(!expanded);
	};

	const wrapped: AssistantUpdateMethod = function patchedUpdateContent(message, ...rest) {
		this.outputPad = 0;
		this.hiddenThinkingLabel = "Thinking...";
		if (!initialized.has(this)) {
			this.hideThinkingBlock = true;
			initialized.add(this);
		}
		const result = Reflect.apply(original, this, [message, ...rest]);
		if (!resolveThinkingTheme() || !Array.isArray(message.content)) return result;

		const regions = this.contentContainer?.children.filter((child) => "child" in child && "onMouse" in child) ?? [];
		if (regions.length === 0) return result;

		const labels = thinkingRuntime.labels!;
		const colorWrappers = thinkingRuntime.colorWrappers!;
		let instanceLabel: ThinkingLabel | undefined;
		let hasExpanded = false;
		for (const candidate of regions) {
			const region = candidate as { child: Component };
			const hidden = region.child as { text?: unknown } | undefined;
			// Pi can load a separate pi-tui copy; don't rely on instanceof.
			if (typeof hidden?.text === "string" && stripAllTerminalControls(hidden.text) === this.hiddenThinkingLabel) {
				instanceLabel ??= labels.get(this);
				if (!instanceLabel) {
					instanceLabel = new ThinkingLabel();
					labels.set(this, instanceLabel);
				}
				region.child = instanceLabel;
			} else {
				hasExpanded = true;
			}
		}
		if (!hasExpanded) return result;

		const runs: string[][] = [];
		let lastWasThinking = false;
		for (const block of message.content) {
			if (typeof block !== "object" || block === null || !("type" in block) || block.type !== "thinking") {
				lastWasThinking = false;
				continue;
			}
			if (!lastWasThinking) runs.push([]);
			lastWasThinking = true;
			if ("thinking" in block && typeof block.thinking === "string" && block.thinking.trim()) {
				runs.at(-1)?.push(block.thinking.trim());
			}
		}
		const visibleRuns = runs.filter((run) => run.length > 0);
		const streaming = Boolean(this.isStreaming);
		for (const [index, run] of visibleRuns.entries()) {
			const region = regions[index] as { child: Component } | undefined;
			if (!region || region.child === instanceLabel) continue;
			const rawText = run.length === 1 ? run[0]! : run.join("\n\n");
			let recolored = colorWrappers.get(region.child);
			if (!recolored) {
				recolored = new ThinkingColor(region.child, rawText, streaming);
				colorWrappers.set(region.child, recolored);
			} else {
				recolored.setSource(rawText, streaming);
			}
			region.child = recolored;
		}
		return result;
	};

	proto.updateContent = wrapped;
	Object.defineProperty(proto, THINKING_PATCH, {
		configurable: true,
		writable: true,
		value: {
			version: THINKING_PATCH_VERSION,
			originalUpdateContent: original,
			wrappedUpdateContent: wrapped,
		} satisfies ThinkingPatchState,
	});
}

// ── settings cache ──
const settingsCache = new Map<string, SettingsFile>();

function getHomeDirectory(): string {
	return process.env.HOME || homedir();
}

function loadSettingsFromDisk(resolvedCwd: string): SettingsFile {
	const home = getHomeDirectory();
	const paths = [
		join(home, ".pi", "settings.json"),
		join(home, ".pi", "agent", "settings.json"),
		join(resolvedCwd, ".pi", "settings.json"),
	];
	const merged: SettingsFile = {};
	for (const path of paths) {
		try {
			if (!existsSync(path)) continue;
			const value: unknown = JSON.parse(readFileSync(path, "utf8"));
			if (value && typeof value === "object") Object.assign(merged, value);
		} catch {
			// An invalid optional settings file must not prevent pi from starting.
		}
	}
	return merged;
}

function readSettings(cwd: string): SettingsFile {
	const direct = settingsCache.get(cwd);
	if (direct) return direct;

	const key = resolve(cwd);
	const cached = settingsCache.get(key);
	if (cached) {
		settingsCache.set(cwd, cached);
		return cached;
	}

	const merged = loadSettingsFromDisk(key);
	settingsCache.set(key, merged);
	if (cwd !== key) settingsCache.set(cwd, merged);
	return merged;
}

function refreshSettingsCache(cwd?: string): void {
	settingsCache.clear();
	if (cwd) readSettings(cwd);
}

function thinkingColor(theme: Theme): string {
	return theme.getColorMode() === "truecolor" ? THINKING_TEXT_TRUECOLOR : THINKING_TEXT_256COLOR;
}

// Recolor only native expanded thinking; keep its Markdown and mouse behavior.
// Also caches by (sourceText, streaming, width, theme colors) so unchanged expanded
// thinking does not re-run Markdown layout or replaceAll on every assistant text delta.
class ThinkingColor implements Component {
	private sourceText: string;
	private streaming: boolean;
	private cachedText?: string;
	private cachedStreaming?: boolean;
	private cachedWidth?: number;
	private sourceLines?: readonly string[];
	private sourceColor?: string;
	private color?: string;
	private cachedLines?: readonly string[];

	constructor(private child: Component, sourceText = "", streaming = false) {
		this.sourceText = sourceText;
		this.streaming = streaming;
	}

	setSource(sourceText: string, streaming: boolean): void {
		if (sourceText === this.sourceText && streaming === this.streaming) return;
		this.sourceText = sourceText;
		this.streaming = streaming;
		this.cachedLines = undefined;
		this.sourceLines = undefined;
	}

	render(width: number): readonly string[] {
		const theme = resolveThinkingTheme();
		if (!theme) return this.child.render(width);
		const sourceColor = theme.getFgAnsi("thinkingText");
		const color = thinkingColor(theme);
		if (
			this.cachedLines &&
			this.cachedWidth === width &&
			this.cachedText === this.sourceText &&
			this.cachedStreaming === this.streaming &&
			this.sourceColor === sourceColor &&
			this.color === color
		) {
			return this.cachedLines;
		}
		const lines = this.child.render(width);
		// Guard against default-foreground themes ("\x1b[39m") or empty ANSI codes:
		// replacing them would corrupt resets or inject escapes between every character.
		if (!sourceColor || sourceColor === "\x1b[39m" || sourceColor === color) {
			this.sourceLines = lines;
			this.sourceColor = sourceColor;
			this.color = color;
			this.cachedWidth = width;
			this.cachedText = this.sourceText;
			this.cachedStreaming = this.streaming;
			this.cachedLines = lines;
			return lines;
		}
		if (this.sourceLines !== lines || this.sourceColor !== sourceColor || this.color !== color || !this.cachedLines) {
			this.sourceLines = lines;
			this.sourceColor = sourceColor;
			this.color = color;
			this.cachedLines = lines.map((line) => line.replaceAll(sourceColor, color));
		}
		this.cachedWidth = width;
		this.cachedText = this.sourceText;
		this.cachedStreaming = this.streaming;
		return this.cachedLines;
	}

	invalidate(): void {
		this.sourceLines = undefined;
		this.cachedLines = undefined;
		this.cachedWidth = undefined;
		this.child.invalidate();
	}
}

function usesTransparentToolShell(cwd: unknown): boolean {
	const mode = readSettings(typeof cwd === "string" ? cwd : process.cwd()).toolBackground;
	return mode !== undefined && mode !== "default";
}

function installPromptFrame(ctx: ExtensionContext): void {
	if (ctx.mode !== "tui") return;
	const ui = ctx.ui;
	const previous = ui.getEditorComponent();
	if (previous && PROMPT_FRAME in previous) return;
	const factory: NonNullable<typeof previous> = (tui, theme, keys) => {
		const editor = previous?.(tui, theme, keys) ?? new CustomEditor(tui, theme, keys, { embedWorkingStatus: true });
		if (!editor.setPaddingX || !editor.borderColor || PROMPT_FRAME in editor) return editor;

		// Reserve the frame inside Pi's own padding so wrapping, IME and mouse coordinates agree.
		const prompt = " > ";
		const inset = 1 + prompt.length;
		const spaces = " ".repeat(inset);
		const setPadding = editor.setPaddingX.bind(editor);
		let padding = 0;
		let appliedPadding: number | undefined;
		editor.setPaddingX = (value) => {
			if (value === padding) return;
			padding = value;
			tui.requestRender();
		};
		const render = editor.render.bind(editor);
		editor.render = (width) => {
			// A single-column wrap can split a wide glyph. Drop the frame on very narrow panes.
			const showFrame = width >= 2 * (inset + padding) + 4;
			const nextPadding = showFrame ? inset + padding : 0;
			if (appliedPadding !== nextPadding) {
				appliedPadding = nextPadding;
				setPadding(nextPadding);
			}
			if (width < 4) return render(4).map((line) => truncateToWidth(line, width, ""));
			const lines = render(width);
			if (!showFrame) return lines;

			// Pi pads text rows but not borders, and appends completion rows after the bottom border.
			const bottom = lines.findIndex((line, i) => i > 0 && !line.startsWith(spaces));
			if (bottom < 2) return lines;

			// Pi updates this on thinking-level, theme and Bash mode changes.
			const border = editor.borderColor ?? theme.borderColor;
			const rule = "─".repeat(width);
			const edge = (line: string, left: string, right: string) => line.includes(rule)
				? border(left + rule.slice(2) + right)
				: border(left) + sliceByColumn(line, 1, width - 2) + border(right);
			const side = border("│");
			const framed = [...lines];
			framed[0] = edge(lines[0], "╭", "╮");
			for (let i = 1; i < bottom; i++) {
				const prefix = i === 1 ? prompt : spaces.slice(1);
				framed[i] = side + prefix + lines[i].slice(inset, -1) + side;
			}
			framed[bottom] = edge(lines[bottom], "╰", "╯");
			return framed;
		};
		Object.defineProperty(editor, PROMPT_FRAME, { value: true });
		return editor;
	};
	Object.defineProperty(factory, PROMPT_FRAME, { value: true });
	ui.setEditorComponent(factory);
}

function configureMinimalUi(ctx: ExtensionContext): void {
	if (!ctx.hasUI) return;
	const ui = ctx.ui;
	thinkingRuntime.theme = ui.theme;
	thinkingRuntime.getTheme = () => ui.theme;
	ui.setWorkingIndicator();
	ui.setWorkingMessage();
	ui.setWorkingVisible(true);
}

function emptyText(): Text {
	return toolText(EMPTY_TEXT);
}

function toolText(value: string, lastComponent?: Component): Text {
	if (lastComponent instanceof Text) {
		lastComponent.setText(value);
		return lastComponent;
	}
	return new Text(value, 0, 0);
}

function patchFirstMessageSpacing(): void {
	const prototype = InteractiveMode.prototype as unknown as Record<PropertyKey, unknown>;
	if (prototype[FIRST_MESSAGE_SPACER_PATCH]) return;

	const original = prototype.addMessageToChat;
	if (typeof original !== "function") return;

	prototype.addMessageToChat = function (
		this: { chatContainer?: { children?: Component[] } },
		message: { role?: unknown; content?: unknown },
		options?: unknown,
	) {
		let needsLeadingSpacer = false;
		if (message.role === "user" && this.chatContainer?.children?.length === 0) {
			if (typeof message.content === "string") {
				needsLeadingSpacer = message.content.length > 0;
			} else if (Array.isArray(message.content)) {
				for (const block of message.content) {
					if (block?.type === "text" && typeof block.text === "string" && block.text.length > 0) {
						needsLeadingSpacer = true;
						break;
					}
				}
			}
		}
		const result = Reflect.apply(original, this, [message, options]);
		if (needsLeadingSpacer && this.chatContainer?.children) {
			this.chatContainer.children.unshift(new Spacer(1));
		}
		return result;
	};
	prototype[FIRST_MESSAGE_SPACER_PATCH] = true;
}

function oneLine(value: unknown, max = 72): string {
	if (typeof value !== "string") return "";
	const normalized = value.replace(/\s+/g, " ").trim();
	if (normalized.length <= max) return normalized;
	return `${normalized.slice(0, Math.max(0, max - 3))}...`;
}

function stringArg(args: unknown, key: string): string {
	if (!args || typeof args !== "object") return "";
	const value = (args as Record<string, unknown>)[key];
	return typeof value === "string" ? value : "";
}

function numberArg(args: unknown, key: string): number | undefined {
	if (!args || typeof args !== "object") return undefined;
	const value = (args as Record<string, unknown>)[key];
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function resolveToolPath(filePath: string, cwd: string): string {
	let normalized = filePath;
	if (normalized === "~") {
		normalized = getHomeDirectory();
	} else if (normalized.startsWith("~/") || (process.platform === "win32" && normalized.startsWith("~\\"))) {
		normalized = join(getHomeDirectory(), normalized.slice(2));
	} else if (/^file:\/\//.test(normalized)) {
		try {
			normalized = fileURLToPath(normalized);
		} catch {
			// Preserve raw value if the file URL is malformed.
		}
	}
	return isAbsolute(normalized) ? resolve(normalized) : resolve(cwd, normalized);
}

function shortPath(cwd: string, value: unknown): string {
	if (typeof value !== "string" || value.length === 0) return "...";

	const absolute = resolveToolPath(value, cwd);
	const relativePath = relative(cwd, absolute);
	if (!relativePath || (!relativePath.startsWith("..") && !isAbsolute(relativePath))) {
		return relativePath || ".";
	}

	const home = getHomeDirectory();
	if (absolute === home) return "~";
	if (absolute.startsWith(`${home}/`)) return `~${absolute.slice(home.length)}`;
	return value;
}

function statusDot(context: RenderContext, theme: Theme): string {
	if (context.isError) return theme.fg("error", "●");
	if (context.isPartial) return theme.fg("muted", "○");
	return theme.fg("success", "●");
}

function renderCallLine(
	label: string,
	summary: string,
	theme: Theme,
	context: RenderContext,
	note = "",
): Text {
	const title = theme.fg("toolTitle", theme.bold(safeResultText(label)));
	summary = safeResultText(summary).replace(/\n/g, " ");
	const suffix = summary ? ` ${theme.fg("accent", summary)}` : "";
	return toolText(`${statusDot(context, theme)} ${title}${suffix}${note}`, context.lastComponent);
}

// Tool output is data, not terminal instructions. Keep only SGR styling;
// consume string controls (including unfinished streaming sequences) as a unit.
function safeResultText(text: string): string {
	// Fast pure character-class check first (avoids regex lookahead scan on plain text).
	if (!text || !ANY_CONTROL_CHECK.test(text)) return text;
	if (!UNSAFE_NON_SGR_CHECK.test(text)) return text;
	return text.replace(TERMINAL_CONTROL_PATTERN, (sequence) => (SAFE_SGR_PATTERN.test(sequence) ? sequence : ""));
}

function stripAllTerminalControls(text: string): string {
	if (!text || !ANY_CONTROL_CHECK.test(text)) return text;
	return text.replace(TERMINAL_CONTROL_PATTERN, "");
}

function* textBlocks(result: TextResult): Generator<string> {
	for (const block of result.content) {
		if (block.type === "text" && typeof block.text === "string" && block.text.length > 0) {
			yield safeResultText(block.text);
		}
	}
}

// Keep one extra line for the overflow hint. Sanitize complete blocks first:
// a terminal string control can span several lines.
function expandedLines(result: TextResult, limit: number): string[] {
	const lines: string[] = [];
	for (const block of textBlocks(result)) {
		const text = lines.length ? block : block.trimStart();
		if (!text) continue;
		for (const line of text.split("\n", limit + 2 - lines.length)) {
			if (lines.length > limit) return lines;
			lines.push(line);
		}
		if (lines.length > limit && lines.at(-1)!.trim()) return lines;
	}
	while (lines.length && !lines.at(-1)!.trim()) lines.pop();
	return lines;
}

function firstTextLine(result: TextResult): string {
	for (const text of textBlocks(result)) {
		const start = text.search(/\S/);
		if (start < 0) continue;
		const newline = text.indexOf("\n", start);
		const end = newline < 0 ? text.length : newline;
		const line = text.slice(start, end).trimEnd();
		if (line) return line;
	}
	return "Tool failed";
}

function outputNotice(result: TextResult): string {
	const path = stringArg(result.details, "fullOutputPath");
	const error = stringArg(result.details, "fullOutputError");
	if (path) return `Full output: ${safeResultText(path).replace(/\n/g, " ")}`;
	if (error) return `Could not save the full output: ${safeResultText(error).replace(/\n/g, " ")}`;
	return "";
}

function sameStringArray(a: readonly string[], b: readonly string[]): boolean {
	if (a === b) return true;
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) {
		if (a[i] !== b[i]) return false;
	}
	return true;
}

// Pre-clip huge ANSI-styled lines before delegating to pi-tui's truncateToWidth,
// which otherwise scans to the end of a long non-ANSI run before segmenting.
function preClipLongLine(line: string, maxCols: number): string {
	if (maxCols <= 0 || line.length <= maxCols * 4 + 256) return line;
	let guaranteedWidth = 0;
	let i = 0;
	const len = line.length;
	while (i < len) {
		const code = line.charCodeAt(i);
		if (code === 0x1b && i + 1 < len && line.charCodeAt(i + 1) === 0x5b) {
			// Skip CSI sequence (\x1b[...[@-~]) without cutting inside it.
			let j = i + 2;
			while (j < len) {
				const c = line.charCodeAt(j++);
				if (c >= 0x40 && c <= 0x7e) break;
			}
			i = j;
			continue;
		}
		if (code >= 0x20 && code <= 0x7e) {
			if (guaranteedWidth > maxCols) return line.slice(0, i + 1);
			guaranteedWidth += 1;
		} else if (code >= 0x4e00 && code <= 0x9fff) {
			if (guaranteedWidth > maxCols) {
				const next = i + 1 < len ? line.charCodeAt(i + 1) : 0x20;
				if ((next >= 0x20 && next <= 0x7e) || (next >= 0x4e00 && next <= 0x9fff)) {
					return line.slice(0, i + 1);
				}
			}
			guaranteedWidth += 2;
		}
		i++;
	}
	return line;
}

function fastTruncateToWidth(line: string, maxWidth: number, ellipsis = "…"): string {
	return truncateToWidth(preClipLongLine(line, maxWidth), maxWidth, ellipsis);
}

class WidthAwarePreview implements Component {
	private sourceLines: string[] = [];
	private cachedWidth: number | undefined;
	private cachedLines: string[] | undefined;

	setLines(lines: string[]): void {
		if (sameStringArray(this.sourceLines, lines)) return;
		this.sourceLines = lines;
		this.invalidate();
	}

	render(width: number): string[] {
		if (this.cachedLines === undefined || this.cachedWidth !== width) {
			this.cachedWidth = width;
			this.cachedLines = this.sourceLines.map((line) => {
				const expanded = line.includes("\t") ? line.replace(/\t/g, "   ") : line;
				return fastTruncateToWidth(expanded, width, "…");
			});
		}
		return this.cachedLines;
	}

	invalidate(): void {
		this.cachedWidth = undefined;
		this.cachedLines = undefined;
	}
}

// Collapsed thinking always renders a single static "Thinking..." label without streaming previews.
class ThinkingLabel implements Component {
	private cachedWidth?: number;
	private cachedColorMode?: string;
	private cachedLines?: string[];

	render(width: number): string[] {
		const theme = resolveThinkingTheme();
		const colorMode = theme?.getColorMode() ?? "none";
		if (this.cachedWidth === width && this.cachedColorMode === colorMode && this.cachedLines) {
			return this.cachedLines;
		}
		const raw = theme ? theme.italic(`${thinkingColor(theme)}Thinking...\x1b[39m`) : "Thinking...";
		this.cachedWidth = width;
		this.cachedColorMode = colorMode;
		this.cachedLines = [truncateToWidth(raw, Math.max(1, width), "…")];
		return this.cachedLines;
	}

	invalidate(): void {
		this.cachedWidth = undefined;
		this.cachedColorMode = undefined;
		this.cachedLines = undefined;
	}
}

function expandHint(): string {
	const key = keyText("app.tools.expand");
	return key ? ` (${key} to expand)` : "";
}

function imageNotice(result: TextResult, context: RenderContext): string {
	const unsupported = stringArg(result.details, "imageUnsupportedByModel");
	const warning = unsupported ? `${oneLine(safeResultText(unsupported))} does not support images (placeholder sent)` : "";
	if (context.showImages && getCapabilities().images) return warning;
	let count = 0;
	for (const block of result.content) if (block.type === "image") count++;
	const images = count > 0 ? `${count} image${count === 1 ? "" : "s"}` : "";
	return [images, warning].filter(Boolean).join(" · ");
}

function formatDuration(ms: number): string {
	return `${(ms / 1000).toFixed(1)}s`;
}

function shellState(context: RenderContext): ShellRenderState {
	context.state ??= {};
	return context.state as ShellRenderState;
}

function branchLines(content: string[], theme: Theme): string[] {
	const rule = theme.fg("borderMuted", "│");
	return content.map((line) => `${rule} ${line}`);
}

function previewComponent(lines: string[], context: RenderContext): Component {
	const component = context.lastComponent instanceof WidthAwarePreview
		? context.lastComponent
		: new WidthAwarePreview();
	component.setLines(lines);
	return component;
}

function sanitizeTailBlock(raw: string): { text: string; truncated: boolean } {
	if (!ANY_CONTROL_CHECK.test(raw) || !UNSAFE_NON_SGR_CHECK.test(raw)) return { text: raw, truncated: false };
	if (raw.length <= LIVE_TAIL_WINDOW_CHARS || STRING_CONTROL_INTRODUCER.test(raw)) {
		return { text: safeResultText(raw), truncated: false };
	}
	// Find a line-aligned slice covering at least COLLAPSED_PREVIEW_LINES + 1 non-empty lines.
	const floor = raw.length - LIVE_TAIL_WINDOW_CHARS;
	let end = raw.length;
	let nonEmpty = 0;
	let start = floor;
	while (end > floor) {
		const nl = raw.lastIndexOf("\n", end - 1);
		const lineStart = nl < floor ? floor : nl + 1;
		if (raw.slice(lineStart, end).trim().length > 0) {
			nonEmpty++;
			if (nonEmpty > COLLAPSED_PREVIEW_LINES) {
				start = lineStart;
				break;
			}
		}
		if (nl < floor) {
			start = floor;
			break;
		}
		end = nl;
	}
	return { text: safeResultText(raw.slice(start)), truncated: start > 0 };
}

// Count hidden lines without allocating a string array for the entire transcript.
// For live tails we only need to know whether a fourth line exists.
function previewTextLines(result: TextResult, tail = false): { preview: string[]; hidden: number } {
	const preview: string[] = [];
	let count = 0;
	for (let i = 0; i < result.content.length; i++) {
		const block = result.content[tail ? result.content.length - i - 1 : i];
		if (block.type !== "text" || typeof block.text !== "string") continue;
		if (tail) {
			const { text, truncated } = sanitizeTailBlock(block.text);
			for (let end = text.length; end > 0;) {
				const start = text.lastIndexOf("\n", end - 1) + 1;
				const line = text.slice(start, end);
				end = start - 1;
				if (!line.trim()) continue;
				if (preview.length === COLLAPSED_PREVIEW_LINES) return { preview, hidden: 1 };
				preview.unshift(line);
			}
			// If sanitizeTailBlock sliced off earlier output and we already have a full tail, report hidden.
			if (truncated && preview.length === COLLAPSED_PREVIEW_LINES) {
				return { preview, hidden: 1 };
			}
		} else {
			const text = safeResultText(block.text);
			let start = 0;
			const len = text.length;
			while (start < len) {
				const nl = text.indexOf("\n", start);
				const end = nl < 0 ? len : nl;
				let hasNonWs = false;
				for (let p = start; p < end; p++) {
					const code = text.charCodeAt(p);
					if (code > 32 && code < 127) {
						hasNonWs = true;
						break;
					}
					if (code !== 32 && code !== 9 && code !== 13 && !/\s/.test(text[p]!)) {
						hasNonWs = true;
						break;
					}
				}
				if (hasNonWs) {
					if (++count <= COLLAPSED_PREVIEW_LINES) {
						let trimEnd = end;
						while (trimEnd > start && (text.charCodeAt(trimEnd - 1) === 32 || text.charCodeAt(trimEnd - 1) === 9 || text.charCodeAt(trimEnd - 1) === 13)) {
							trimEnd--;
						}
						preview.push(text.slice(start, trimEnd));
					}
				}
				if (nl < 0) break;
				start = nl + 1;
			}
		}
	}
	return { preview, hidden: Math.max(0, count - preview.length) };
}

function collapsedPreview(result: TextResult, theme: Theme, context: RenderContext): Component | undefined {
	const { preview, hidden } = previewTextLines(result);
	const lines = branchLines(preview.map((line) => theme.fg("muted", line)), theme);
	if (hidden) {
		lines.push(theme.fg("dim", `  … +${hidden} line${hidden === 1 ? "" : "s"}${expandHint()}`));
	}

	const notice = imageNotice(result, context);
	if (notice) lines.push(theme.fg("muted", `  ${notice}`));

	const output = outputNotice(result);
	if (output && !preview.some((line) => line.includes(output))) lines.push(theme.fg("muted", `  ${output}`));
	const state = context.state as ShellRenderState | undefined;
	const duration = state?.durationMs ?? (state?.startedAt !== undefined && state.endedAt !== undefined
		? state.endedAt - state.startedAt : undefined);
	if (duration !== undefined) lines.push(theme.fg("dim", `  took ${formatDuration(duration)}`));
	return lines.length > 0 ? previewComponent(lines, context) : undefined;
}

function liveTailPreview(result: TextResult, theme: Theme, context: RenderContext): Component | undefined {
	const { preview, hidden } = previewTextLines(result, true);
	const lines = hidden ? [theme.fg("dim", "  …")] : [];
	lines.push(...branchLines(preview.map((line) => theme.fg("muted", line)), theme));
	const notice = imageNotice(result, context);
	if (notice) lines.push(theme.fg("muted", `  ${notice}`));
	return lines.length > 0 ? previewComponent(lines, context) : undefined;
}

function renderMinimalResult(
	result: TextResult,
	expanded: boolean,
	theme: Theme,
	context: RenderContext,
): Component {
	if (context.isPartial) return liveTailPreview(result, theme, context) ?? emptyText();

	if (!expanded && !context.isError) return collapsedPreview(result, theme, context) ?? emptyText();

	const raw = expanded ? expandedLines(result, expandedLimit(context.cwd)) : [firstTextLine(result)];
	const color = context.isError ? "error" : "toolOutput";
	const output = outputNotice(result);
	// Pi also appends a bracketed truncation note. Keep its path outside the visual cap.
	if (output && raw.at(-1)?.startsWith("[Showing ") && raw.at(-1)?.endsWith(`${output}]`)) {
		raw[raw.length - 1] = raw.at(-1)!.slice(0, -output.length - 1).trimEnd() + "]";
	}
	const body = branchLines(raw.map((line) => theme.fg(color, line)), theme);
	const footer = [imageNotice(result, context), output]
		.filter(Boolean)
		.map((notice) => theme.fg("muted", `  ${notice}`));
	return boundedPreview(body, footer, expanded, theme, context);
}

type DiffSummary = { added: number; removed: number; newFile: boolean };

const WRITE_EDIT_DETAILS_KEY = "piCcTools";
type WriteEditDetails = {
	diffSummary?: DiffSummary;
};

const editSummaryCache = new WeakMap<object, DiffSummary | null>();

function countTextLines(text: string): number {
	if (!text) return 0;
	let count = 0;
	const len = text.length;
	for (let i = 0; i < len; i++) {
		const code = text.charCodeAt(i);
		if (code === 10) {
			count++;
		} else if (code === 13) {
			count++;
			if (i + 1 < len && text.charCodeAt(i + 1) === 10) i++;
		}
	}
	const last = text.charCodeAt(len - 1);
	if (last !== 10 && last !== 13) count++;
	return count;
}

function splitTextLines(text: string): string[] {
	if (!text) return [];
	const lines = text.replace(/\r\n?/g, "\n").split("\n");
	if (lines.at(-1) === "") lines.pop();
	return lines;
}

function countCommonLines(before: readonly string[], after: readonly string[]): number {
	if (before.length === 0 || after.length === 0) return 0;
	// Bound complete-rewrite work; large unmatched middles are summarized as
	// removed and added instead of making write latency quadratic.
	if (before.length * after.length > MAX_LINE_DIFF_CELLS) return 0;

	const columns = after.length + 1;
	let previous = new Uint32Array(columns);
	let current = new Uint32Array(columns);
	for (const beforeLine of before) {
		for (let column = 1; column < columns; column++) {
			current[column] = beforeLine === after[column - 1]
				? previous[column - 1]! + 1
				: Math.max(previous[column]!, current[column - 1]!);
		}
		[previous, current] = [current, previous];
		current.fill(0);
	}
	return previous[after.length]!;
}

function summarizeTextChange(before: string[], after: string[], newFile: boolean): DiffSummary {
	let start = 0;
	while (start < before.length && start < after.length && before[start] === after[start]) start++;

	let beforeEnd = before.length;
	let afterEnd = after.length;
	while (beforeEnd > start && afterEnd > start && before[beforeEnd - 1] === after[afterEnd - 1]) {
		beforeEnd--;
		afterEnd--;
	}

	const changedBefore = before.slice(start, beforeEnd);
	const changedAfter = after.slice(start, afterEnd);
	const common = countCommonLines(changedBefore, changedAfter);
	return {
		added: changedAfter.length - common,
		removed: changedBefore.length - common,
		newFile,
	};
}

function summarizeEditResult(result: TextResult): DiffSummary | undefined {
	if (!result.details || typeof result.details !== "object") return undefined;
	const cached = editSummaryCache.get(result.details);
	if (cached !== undefined) return cached ?? undefined;

	const diff = (result.details as { diff?: unknown }).diff;
	if (typeof diff !== "string" || diff.length === 0) {
		editSummaryCache.set(result.details, null);
		return undefined;
	}

	let added = 0;
	let removed = 0;
	let start = 0;
	const len = diff.length;
	while (start < len) {
		const ch = diff.charCodeAt(start);
		if (ch === 43) added++; // '+'
		else if (ch === 45) removed++; // '-'
		const nl = diff.indexOf("\n", start);
		if (nl < 0) break;
		start = nl + 1;
	}
	const summary: DiffSummary = { added, removed, newFile: false };
	editSummaryCache.set(result.details, summary);
	return summary;
}

function withDiffSummary(existingDetails: unknown, summary: DiffSummary): Record<string, unknown> {
	const base = existingDetails && typeof existingDetails === "object" && !Array.isArray(existingDetails)
		? { ...(existingDetails as Record<string, unknown>) }
		: {};
	const previous = base[WRITE_EDIT_DETAILS_KEY];
	const extensionDetails: WriteEditDetails = previous && typeof previous === "object" && !Array.isArray(previous)
		? { ...(previous as WriteEditDetails), diffSummary: summary }
		: { diffSummary: summary };
	base[WRITE_EDIT_DETAILS_KEY] = extensionDetails;
	return base;
}

function diffSummaryLine(summary: DiffSummary | undefined, theme: Theme): string | undefined {
	if (!summary) return undefined;

	const parts: string[] = [];
	if (summary.newFile) parts.push(theme.fg("muted", "new file"));
	if (summary.added > 0) parts.push(theme.fg("success", `+${summary.added}`));
	if (summary.removed > 0) parts.push(theme.fg("error", `-${summary.removed}`));
	if (summary.added === 0 && summary.removed === 0) parts.push(theme.fg("muted", "unchanged"));
	return parts.length > 0 ? parts.join(" ") : undefined;
}

function writeEditSummary(result: TextResult): DiffSummary | undefined {
	if (!result.details || typeof result.details !== "object" || Array.isArray(result.details)) return undefined;
	const extensionDetails = (result.details as Record<string, unknown>)[WRITE_EDIT_DETAILS_KEY];
	return extensionDetails && typeof extensionDetails === "object" && !Array.isArray(extensionDetails)
		? (extensionDetails as WriteEditDetails).diffSummary
		: undefined;
}

type FileChangeRenderState = {
	callLine?: FileChangeCallLine;
};

const pathGraphemeSegmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

function takePrefixByWidth(text: string, maxWidth: number): string {
	if (maxWidth <= 0) return "";
	let result = "";
	let width = 0;
	for (const { segment } of pathGraphemeSegmenter.segment(text)) {
		const w = visibleWidth(segment);
		if (width + w > maxWidth) break;
		result += segment;
		width += w;
	}
	return result;
}

function takeSuffixByWidth(text: string, maxWidth: number): string {
	if (maxWidth <= 0) return "";
	const segments: string[] = [];
	for (const { segment } of pathGraphemeSegmenter.segment(text)) segments.push(segment);
	let width = 0;
	let start = segments.length;
	for (let i = segments.length - 1; i >= 0; i--) {
		const w = visibleWidth(segments[i]!);
		if (width + w > maxWidth) break;
		width += w;
		start = i;
	}
	return segments.slice(start).join("");
}

function middleTruncateText(text: string, maxWidth: number): string {
	if (maxWidth <= 0) return "";
	if (maxWidth === 1) return "…";
	const bodyBudget = maxWidth - 1;
	const headBudget = Math.floor(bodyBudget / 2);
	const tailBudget = bodyBudget - headBudget;
	return `${takePrefixByWidth(text, headBudget)}…${takeSuffixByWidth(text, tailBudget)}`;
}

// Truncates long file paths to fit on one row while preserving the filename and (+N -N) summary.
function truncatePathToWidth(path: string, maxWidth: number): string {
	if (maxWidth <= 0) return "";
	if (visibleWidth(path) <= maxWidth) return path;
	if (maxWidth === 1) return "…";

	const lastSlash = path.lastIndexOf("/");
	if (lastSlash >= 0) {
		const basename = path.slice(lastSlash + 1);
		const tailWidth = visibleWidth(basename) + 1;
		if (tailWidth + 1 <= maxWidth) {
			let suffixStart = lastSlash;
			while (suffixStart > 0) {
				const prevSlash = path.lastIndexOf("/", suffixStart - 1);
				if (prevSlash < 0) break;
				if (visibleWidth(path.slice(prevSlash)) + 1 > maxWidth) break;
				suffixStart = prevSlash;
			}
			const suffix = path.slice(suffixStart);
			const leftover = maxWidth - visibleWidth(suffix) - 1;
			const firstSlash = path.indexOf("/");
			if (firstSlash >= 0 && firstSlash < suffixStart && leftover > 0) {
				const leading = path.slice(0, firstSlash + 1);
				if (visibleWidth(leading) <= leftover) {
					return `${leading}…${suffix}`;
				}
			}
			return `…${suffix}`;
		}
		if (maxWidth >= 10) {
			return `…/${middleTruncateText(basename, maxWidth - 2)}`;
		}
		return middleTruncateText(basename, maxWidth);
	}

	return middleTruncateText(path, maxWidth);
}

function sameDiffSummary(a: DiffSummary | undefined, b: DiffSummary | undefined): boolean {
	if (a === b) return true;
	if (!a || !b) return false;
	return a.added === b.added && a.removed === b.removed && a.newFile === b.newFile;
}

class FileChangeCallLine implements Component {
	private dot = "";
	private label = "";
	private path = "";
	private theme?: Theme;
	private summary?: DiffSummary;
	private cachedWidth?: number;
	private cachedLines?: string[];

	setCall(dot: string, label: string, path: string, theme: Theme): void {
		if (this.dot === dot && this.label === label && this.path === path && this.theme === theme) return;
		this.dot = dot;
		this.label = label;
		this.path = path;
		this.theme = theme;
		this.invalidate();
	}

	setSummary(summary: DiffSummary | undefined): void {
		if (sameDiffSummary(this.summary, summary)) return;
		this.summary = summary;
		this.invalidate();
	}

	render(width: number): string[] {
		if (this.cachedWidth === width && this.cachedLines) return this.cachedLines;
		const safeWidth = Math.max(1, width);
		const theme = this.theme!;
		const prefix = `${this.dot} ${theme.fg("toolTitle", theme.bold(this.label))}`;
		const summaryText = diffSummaryLine(this.summary, theme);
		const suffix = summaryText ? ` ${theme.fg("dim", "(")}${summaryText}${theme.fg("dim", ")")}` : "";
		const prefixWidth = visibleWidth(prefix);
		const suffixWidth = suffix ? visibleWidth(suffix) : 0;
		const pathBudget = safeWidth - prefixWidth - 1 - suffixWidth;

		let line: string;
		if (pathBudget >= 1) {
			const clippedPath = truncatePathToWidth(this.path, pathBudget);
			line = `${prefix} ${theme.fg("accent", clippedPath)}${suffix}`;
		} else {
			line = fastTruncateToWidth(`${prefix} ${theme.fg("accent", this.path)}${suffix}`, safeWidth, "…");
		}
		if (visibleWidth(line) > safeWidth) {
			line = fastTruncateToWidth(line, safeWidth, "…");
		}

		this.cachedWidth = width;
		this.cachedLines = [line];
		return this.cachedLines;
	}

	invalidate(): void {
		this.cachedWidth = undefined;
		this.cachedLines = undefined;
	}
}

function fileChangeState(context: RenderContext): FileChangeRenderState {
	context.state ??= {};
	return context.state as FileChangeRenderState;
}

function renderFileChangeCall(label: string, args: unknown, theme: Theme, context: RenderContext): Component {
	const state = fileChangeState(context);
	const component = context.lastComponent instanceof FileChangeCallLine
		? context.lastComponent
		: state.callLine instanceof FileChangeCallLine
			? state.callLine
			: new FileChangeCallLine();
	state.callLine = component;
	const fp = stripAllTerminalControls(shortPath(context.cwd, stringArg(args, "path")))
		.replace(/\r/g, "")
		.replace(/\n/g, " ")
		.replace(/\t/g, "   ");
	component.setCall(statusDot(context, theme), label, fp, theme);
	if (context.isPartial || context.isError) component.setSummary(undefined);
	return component;
}

function renderWriteEditResult(
	result: TextResult,
	options: { expanded: boolean },
	theme: Theme,
	context: RenderContext,
): Component {
	const state = fileChangeState(context);
	if (context.isPartial) {
		state.callLine?.setSummary(undefined);
		return emptyText();
	}
	if (context.isError) {
		state.callLine?.setSummary(undefined);
		return renderMinimalResult(result, options.expanded, theme, context);
	}

	const summary = writeEditSummary(result) ?? summarizeEditResult(result);
	const line = diffSummaryLine(summary, theme);
	if (line) {
		if (state.callLine) {
			state.callLine.setSummary(summary);
			return emptyText();
		}
		return previewComponent(branchLines([line], theme), context);
	}

	state.callLine?.setSummary(undefined);
	return renderMinimalResult(result, options.expanded, theme, context);
}

function renderBuiltinResult(
	result: TextResult,
	options: { expanded: boolean },
	theme: Theme,
	context: RenderContext,
): Component {
	return renderMinimalResult(result, options.expanded, theme, context);
}

const runningShellTimers = new Set<ShellRenderState>();

function stopShellTimer(state: ShellRenderState): void {
	if (state.interval === undefined) return;
	clearInterval(state.interval);
	state.interval = undefined;
	state.endedAt ??= Date.now();
	runningShellTimers.delete(state);
}

function stopShellTimers(): void {
	for (const state of runningShellTimers) stopShellTimer(state);
}

function renderShellResult(
	result: TextResult,
	options: { expanded: boolean },
	theme: Theme,
	context: RenderContext,
): Component {
	const state = shellState(context);
	if (!context.isPartial) state.durationMs = context.durationMs;
	if (state.startedAt !== undefined && context.isPartial && !context.isError && state.endedAt === undefined && state.interval === undefined) {
		state.interval = setInterval(() => context.invalidate?.(), 1_000);
		state.interval.unref?.();
		runningShellTimers.add(state);
	}
	if (state.startedAt !== undefined && (!context.isPartial || context.isError)) {
		state.endedAt ??= Date.now();
		stopShellTimer(state);
	}
	// On 1s elapsed-timer ticks, reuse the live preview component without rescanning unchanged stdout.
	if (
		context.isPartial &&
		!context.isError &&
		context.lastComponent instanceof WidthAwarePreview &&
		state.lastPartialContent === result.content &&
		state.lastPartialDetails === result.details &&
		state.lastPartialShowImages === context.showImages &&
		state.lastPartialTheme === theme
	) {
		return context.lastComponent;
	}
	const component = renderBuiltinResult(result, options, theme, context);
	if (context.isPartial && !context.isError) {
		state.lastPartialContent = result.content;
		state.lastPartialDetails = result.details;
		state.lastPartialShowImages = context.showImages;
		state.lastPartialTheme = theme;
	} else {
		state.lastPartialContent = undefined;
		state.lastPartialDetails = undefined;
		state.lastPartialShowImages = undefined;
		state.lastPartialTheme = undefined;
	}
	return component;
}

function genericLabel(name: string): string {
	if (/^mcp(?:__|:|[-_])/.test(name)) return "MCP";
	const words = name.replace(/[_-]+/g, " ").trim();
	if (!words) return "Tool";
	return words[0]!.toUpperCase() + words.slice(1);
}

function genericSummary(args: unknown): string {
	// todo tool: show action + subject
	const action = stringArg(args, "action");
	if (action) {
		const subject = stringArg(args, "subject");
		return subject ? `${action}: ${oneLine(subject, 56)}` : action;
	}
	// ask_user_question: show the question text
	const question = stringArg(args, "question");
	if (question) return oneLine(question, 72);
	// generic: first non-empty known key
	for (const key of ["path", "file_path", "command", "pattern", "query", "url", "name"]) {
		const value = stringArg(args, key);
		if (value) return oneLine(value);
	}
	return EMPTY_TEXT;
}

function renderGenericResult(
	result: TextResult,
	options: { expanded: boolean },
	theme: Theme,
	context: RenderContext,
): Component {
	if (context.isPartial) {
		const first = firstTextLine(result);
		const lines = first && first !== "Tool failed"
			? branchLines([theme.fg("muted", truncateToWidth(first, 120, "..."))], theme) : [];
		const notice = imageNotice(result, context);
		if (notice) lines.push(theme.fg("muted", `  ${notice}`));
		return lines.length > 0 ? previewComponent(lines, context) : emptyText();
	}

	return renderMinimalResult(result, options.expanded, theme, context);
}

type CodemodeCall = {
	id: string;
	name: string;
	args: string;
	status: "running" | "ok" | "error" | "cancelled";
	durationMs?: number;
	error?: string;
	cost?: number;
};

function isCodemodeCall(value: unknown): value is CodemodeCall {
	if (!value || typeof value !== "object") return false;
	const call = value as Record<string, unknown>;
	return typeof call.id === "string" && typeof call.name === "string" && typeof call.args === "string"
		&& typeof call.status === "string"
		&& (call.status === "running" || call.status === "ok" || call.status === "error" || call.status === "cancelled")
		&& (call.error === undefined || typeof call.error === "string")
		&& (call.durationMs === undefined || (typeof call.durationMs === "number" && Number.isFinite(call.durationMs) && call.durationMs >= 0))
		&& (call.cost === undefined || (typeof call.cost === "number" && Number.isFinite(call.cost) && call.cost >= 0));
}

function expandedLimit(cwd: string): number {
	const max = readSettings(cwd).expandedPreviewMaxLines;
	return typeof max === "number" && Number.isFinite(max) && max > 0 ? Math.max(1, Math.floor(max)) : DEFAULT_EXPANDED_LINES;
}

// Expanded long JSON/code wraps, but its visual rows are capped as well as logical rows.
// Footer metadata remains visible even when the body reaches that cap.
class BoundedPreview implements Component {
	private lines: string[] = [];
	private footer: string[] = [];
	private limit?: number;
	private theme?: Theme;
	private cachedWidth?: number;
	private cachedLines?: string[];

	setLines(lines: string[], footer: string[], limit: number | undefined, theme: Theme): void {
		const normalizedLines = lines.map((line) => (line.includes("\t") ? line.replace(/\t/g, "   ") : line));
		const normalizedFooter = footer.map((line) => (line.includes("\t") ? line.replace(/\t/g, "   ") : line));
		if (
			this.limit === limit &&
			this.theme === theme &&
			sameStringArray(this.lines, normalizedLines) &&
			sameStringArray(this.footer, normalizedFooter)
		) {
			return;
		}
		this.lines = normalizedLines;
		this.footer = normalizedFooter;
		this.limit = limit;
		this.theme = theme;
		this.invalidate();
	}

	render(width: number): string[] {
		if (this.cachedWidth === width && this.cachedLines) return this.cachedLines;
		const safeWidth = Math.max(1, width);
		const output: string[] = [];
		let hidden = false;

		if (this.limit === undefined) {
			for (const line of this.lines) output.push(fastTruncateToWidth(line, safeWidth, "…"));
			for (const line of this.footer) output.push(fastTruncateToWidth(line, safeWidth, "…"));
		} else {
			const fastCheckMaxLen = safeWidth * 4 + 256;
			for (let index = 0; index < this.lines.length; index++) {
				const line = this.lines[index]!;
				const remaining = this.limit - output.length;
				if (
					!line.includes("\n") &&
					(line.length * 2 <= safeWidth || (line.length <= fastCheckMaxLen && visibleWidth(line) <= safeWidth))
				) {
					output.push(line);
					if (output.length < this.limit) continue;
					hidden = index < this.lines.length - 1;
					break;
				}
				// One extra row detects overflow without laying out the entire output.
				const prefix = fastTruncateToWidth(line, safeWidth * (remaining + 1), "");
				const wrapped = wrapTextWithAnsi(prefix, safeWidth);
				const take = Math.min(remaining, wrapped.length);
				for (let j = 0; j < take; j++) {
					const row = wrapped[j]!;
					output.push(safeWidth < 2 ? truncateToWidth(row, safeWidth, "…") : row);
				}
				hidden = prefix !== line || wrapped.length > remaining;
				if (hidden || output.length === this.limit) {
					hidden ||= index < this.lines.length - 1;
					break;
				}
			}
			if (hidden) output.push(fastTruncateToWidth(this.theme!.fg("dim", "  … more lines (preview limit)"), safeWidth, "…"));
			for (const line of this.footer) {
				for (const row of wrapTextWithAnsi(line, safeWidth)) {
					output.push(safeWidth < 2 ? truncateToWidth(row, safeWidth, "…") : row);
				}
			}
		}

		this.cachedLines = output;
		this.cachedWidth = width;
		return this.cachedLines;
	}

	invalidate(): void {
		this.cachedWidth = undefined;
		this.cachedLines = undefined;
	}
}

function boundedPreview(lines: string[], footer: string[], expanded: boolean, theme: Theme, context: RenderContext, extraRows = 0): Component {
	const component = context.lastComponent instanceof BoundedPreview ? context.lastComponent : new BoundedPreview();
	component.setLines(lines, footer, expanded ? expandedLimit(context.cwd) + extraRows : undefined, theme);
	return component;
}

function firstCodemodeSummaryLine(rawCode: string): string {
	let start = 0;
	const len = rawCode.length;
	while (start < len) {
		const nl = rawCode.indexOf("\n", start);
		const end = nl < 0 ? len : nl;
		const line = rawCode.slice(start, end);
		if (line.trim() && !/^\s*\/\/\s*@options:/.test(line)) {
			return stripAllTerminalControls(line).replace(/\r/g, "").replace(/\t/g, "   ");
		}
		if (nl < 0) break;
		start = nl + 1;
	}
	return "";
}

function renderCodemodeCall(args: unknown, theme: Theme, context: RenderContext): Component {
	const rawCode = stringArg(args, "code");
	const title = `${statusDot(context, theme)} ${theme.fg("toolTitle", theme.bold("Codemode"))}`;
	if (!context.expanded) {
		const summary = firstCodemodeSummaryLine(rawCode);
		return boundedPreview([`${title}${summary ? ` ${theme.fg("accent", oneLine(summary))}` : ""}`], [], false, theme, context);
	}
	const limit = expandedLimit(context.cwd) + 1;
	const code = stripAllTerminalControls(rawCode).replace(/\r/g, "").replace(/\t/g, "   ");
	return boundedPreview([title, ...branchLines(code.trimEnd().split("\n", limit).map((line) => theme.fg("muted", line)), theme)], [], true, theme, context);
}

function formatCost(cost: number): string {
	return `$${cost === 0 || cost >= 0.01 ? cost.toFixed(2) : cost.toPrecision(2)}`;
}

function codemodeCallLine(call: CodemodeCall, expanded: boolean, theme: Theme, remaining: number): string[] {
	const color = call.status === "error" ? "error" : call.status === "ok" ? "success" : "muted";
	const icon = call.status === "running" ? "○" : call.status === "cancelled" ? "⊘" : "●";
	const args = stripAllTerminalControls(call.args);
	const duration = call.durationMs === undefined ? "" : ` ${theme.fg("dim", formatDuration(call.durationMs))}`;
	const cost = call.cost === undefined ? "" : ` ${theme.fg("dim", formatCost(call.cost))}`;
	const suffix = `${duration}${cost}`;
	const line = `${theme.fg(color, icon)} ${theme.fg("toolTitle", safeResultText(call.name))} ${theme.fg("muted", expanded ? args : oneLine(args))}${suffix}`;
	const error = expanded && call.error ? safeResultText(call.error).split("\n", remaining).map((text) => theme.fg("error", text)) : [];
	return [line, ...error];
}

function collectCodemodeOutputLines(output: TextResult, maxLines: number): string[] {
	const lines: string[] = [];
	if (maxLines <= 0) return lines;
	for (const block of textBlocks(output)) {
		let start = 0;
		const len = block.length;
		while (start < len && lines.length < maxLines) {
			const nl = block.indexOf("\n", start);
			const end = nl < 0 ? len : nl;
			if (end > start) {
				lines.push(block.slice(start, end));
			}
			if (nl < 0) break;
			start = nl + 1;
		}
		if (lines.length >= maxLines) break;
	}
	return lines;
}

function renderCodemodeResult(result: TextResult, options: { expanded: boolean }, theme: Theme, context: RenderContext): Component {
	const details = result.details && typeof result.details === "object" ? result.details as Record<string, unknown> : {};
	const rawCalls = Array.isArray(details.calls) ? details.calls : [];
	const limit = expandedLimit(context.cwd);

	// Single pass over calls for validation, preview selection, and summary counts/costs.
	let totalCalls = 0;
	let errorCount = 0;
	let cancelledCount = 0;
	let runningCount = 0;
	let totalCost = 0;
	let hasCost = false;
	const shown: CodemodeCall[] = [];
	for (const raw of rawCalls) {
		if (!isCodemodeCall(raw)) continue;
		totalCalls++;
		if (raw.status === "error") errorCount++;
		else if (raw.status === "cancelled") cancelledCount++;
		else if (raw.status === "running") runningCount++;
		if (raw.cost !== undefined) {
			hasCost = true;
			totalCost += raw.cost;
		}
		if (options.expanded) {
			if (shown.length < limit + 1) shown.push(raw);
		} else {
			shown.push(raw);
			if (shown.length > COLLAPSED_PREVIEW_LINES) shown.shift();
		}
	}

	const lines: string[] = [];
	if (!options.expanded && shown.length < totalCalls) {
		lines.push(theme.fg("dim", `  … +${totalCalls - shown.length} calls${expandHint()}`));
	}
	for (const call of shown) {
		if (options.expanded && lines.length > limit) break;
		const rows = codemodeCallLine(call, options.expanded, theme, Math.max(1, limit - lines.length));
		for (const line of branchLines(rows, theme)) lines.push(line);
	}

	const first = result.content[0];
	const header = first?.type === "text" && typeof first.text === "string"
		? /^Script (?:completed|failed)\nWall time (\d+(?:\.\d+)?) seconds\nOutput:\n$/.exec(first.text) : null;
	if (!context.isPartial && (!options.expanded || lines.length <= limit)) {
		const output = { content: header ? result.content.slice(1) : result.content };
		if (context.isError && !options.expanded) {
			const text = Array.from(textBlocks(output)).join("\n");
			// Pi joins adjacent output blocks. The executor appends the real error last.
			const marker = "Script error:\n";
			const index = header ? text.lastIndexOf(marker) : -1;
			const error = index >= 0 && (index === 0 || text[index - 1] === "\n") ? text.slice(index + marker.length) : text;
			lines.push(...branchLines([theme.fg("error", firstTextLine({ content: [{ type: "text", text: error }] }))], theme));
		} else if (options.expanded) {
			const preview = collectCodemodeOutputLines(output, limit - lines.length + 2);
			const color = context.isError ? "error" : "toolOutput";
			lines.push(...branchLines(preview.map((line) => theme.fg(color, line)), theme));
		} else {
			const { preview, hidden } = previewTextLines(output);
			const color = context.isError ? "error" : "muted";
			lines.push(...branchLines(preview.filter(Boolean).map((line) => theme.fg(color, line)), theme));
			if (hidden) lines.push(theme.fg("dim", `  … +${hidden} lines${expandHint()}`));
		}
	}

	const summary: string[] = [];
	if (errorCount > 0) summary.push(theme.fg("error", `${errorCount} failed`));
	if (cancelledCount > 0) summary.push(theme.fg("muted", `${cancelledCount} cancelled`));
	if (runningCount > 0) summary.push(theme.fg("muted", `${runningCount} running`));
	if (totalCalls > 0) summary.push(`${totalCalls} calls`);
	const duration = context.durationMs ?? (!context.isPartial && header ? Number(header[1]) * 1000 : undefined);
	if (duration !== undefined) summary.push(`took ${formatDuration(duration)}`);
	if (hasCost) summary.push(`models ${formatCost(totalCost)}`);
	const footer = summary.length > 0 ? [theme.fg("dim", `  ${summary.join(" · ")}`)] : [];
	if (!context.isPartial) {
		const notice = imageNotice(result, context);
		if (notice) footer.push(theme.fg("muted", `  ${notice}`));
		const outputPath = outputNotice(result);
		if (outputPath) footer.push(theme.fg("muted", `  ${outputPath}`));
	}
	return boundedPreview(lines, footer, options.expanded, theme, context);
}

function shellRenderers(label: string, prompt: string): ToolRenderers {
	return {
		renderShell: "self",
		renderCall(args, theme, context) {
			const state = shellState(context as RenderContext);
			if (context.executionStarted && state.startedAt === undefined) {
				state.startedAt = Date.now();
				state.endedAt = undefined;
			}
			const command = oneLine(stringArg(args, "command"), 96) || "...";
			const timeout = numberArg(args, "timeout");
			const suffix = timeout === undefined ? "" : ` (timeout ${timeout}s)`;
			const note = context.isPartial && state.startedAt !== undefined
				? ` ${theme.fg("dim", `(${formatDuration(Date.now() - state.startedAt)})`)}`
				: "";
			return renderCallLine(label, `${prompt} ${command}${suffix}`, theme, context as RenderContext, note);
		},
		renderResult: renderShellResult as ToolRenderers["renderResult"],
	};
}

const BUILT_IN_TOOL_RENDERERS: Record<string, ToolRenderers> = {
	read: {
		renderShell: "self",
		renderCall(args, theme, context) {
			let summary = shortPath(context.cwd, stringArg(args, "path"));
			const offset = numberArg(args, "offset");
			const limit = numberArg(args, "limit");
			if (offset !== undefined || limit !== undefined) {
				const range = [offset !== undefined ? `offset=${offset}` : "", limit !== undefined ? `limit=${limit}` : ""]
					.filter(Boolean)
					.join(", ");
				summary += ` (${range})`;
			}
			return renderCallLine("Read", summary, theme, context as RenderContext);
		},
		renderResult: renderBuiltinResult as ToolRenderers["renderResult"],
	},
	bash: shellRenderers("Bash", "$"),
	grep: {
		renderShell: "self",
		renderCall(args, theme, context) {
			const pattern = oneLine(stringArg(args, "pattern"), 48) || "...";
			const path = shortPath(context.cwd, stringArg(args, "path") || ".");
			const glob = stringArg(args, "glob");
			const suffix = glob ? ` (${oneLine(glob, 32)})` : "";
			return renderCallLine("Grep", `/${pattern}/ in ${path}${suffix}`, theme, context as RenderContext);
		},
		renderResult: renderBuiltinResult as ToolRenderers["renderResult"],
	},
	find: {
		renderShell: "self",
		renderCall(args, theme, context) {
			const pattern = oneLine(stringArg(args, "pattern"), 48) || "...";
			const path = shortPath(context.cwd, stringArg(args, "path") || ".");
			const limit = numberArg(args, "limit");
			const suffix = limit === undefined ? "" : ` (limit ${limit})`;
			return renderCallLine("Find", `${pattern} in ${path}${suffix}`, theme, context as RenderContext);
		},
		renderResult: renderBuiltinResult as ToolRenderers["renderResult"],
	},
	ls: {
		renderShell: "self",
		renderCall(args, theme, context) {
			const path = shortPath(context.cwd, stringArg(args, "path") || ".");
			const limit = numberArg(args, "limit");
			const suffix = limit === undefined ? "" : ` (limit ${limit})`;
			return renderCallLine("List", `${path}${suffix}`, theme, context as RenderContext);
		},
		renderResult: renderBuiltinResult as ToolRenderers["renderResult"],
	},
	write: {
		renderShell: "self",
		renderCall(args, theme, context) {
			return renderFileChangeCall("Write", args, theme, context as RenderContext);
		},
		renderResult: renderWriteEditResult as ToolRenderers["renderResult"],
	},
	edit: {
		renderShell: "self",
		renderCall(args, theme, context) {
			return renderFileChangeCall("Edit", args, theme, context as RenderContext);
		},
		renderResult: renderWriteEditResult as ToolRenderers["renderResult"],
	},
};

// ── Antigravity mirror tools (pi-antigravity-thin-client) ──
// Display only. This extension must load before the thin client: Pi runs renderer
// resolvers in load order, and the thin client does not call `next()` for `agy_*`.
type AgyDiff = { path: string; oldText: string; newText: string };

const AGY_TOOL_LABELS: Record<string, string> = {
	ask_question: "Question",
	update_steps: "Plan",
	schedule: "Timer",
	manage_task: "Task",
	swarm: "Swarm",
	post_message: "Swarm",
	read_board: "Swarm",
	swarm_wait: "Swarm",
};
const AGY_RUN_TITLE = /^(?:run|running)\s+(\S+?)\??$/i;
const AGY_TIMESTAMP_HEADER = /^(?:(?:[ \t]*\n)*[ \t]*(?:Created|Completed) At:[ \t]*\S[^\n]*(?:\n|$))+(?:[ \t]*\n)*/;
const agyContentCache = new WeakMap<readonly TextBlock[], readonly TextBlock[]>();

// agy prefixes results with `Created At:` / `Completed At:` lines. Return the same
// array for the same input so the live shell preview can reuse its component.
function withoutAgyTimestamps(result: TextResult): TextResult {
	let content = agyContentCache.get(result.content);
	if (!content) {
		let changed = false;
		const stripped = result.content.map((block) => {
			if (block.type !== "text" || typeof block.text !== "string") return block;
			const text = block.text.replace(AGY_TIMESTAMP_HEADER, "");
			if (text === block.text) return block;
			changed = true;
			return { ...block, text };
		});
		content = changed ? stripped : result.content;
		agyContentCache.set(result.content, content);
	}
	return content === result.content ? result : { content, details: result.details };
}

function agyDetail(result: TextResult, key: "diffs" | "questions"): unknown[] {
	const value = result.details && typeof result.details === "object"
		? (result.details as Record<string, unknown>)[key]
		: undefined;
	return Array.isArray(value) ? value : [];
}

function isAgyDiff(value: unknown): value is AgyDiff {
	if (!value || typeof value !== "object") return false;
	const diff = value as Partial<AgyDiff>;
	return typeof diff.path === "string" && typeof diff.oldText === "string" && typeof diff.newText === "string";
}

function renderAgyGenericCall(args: unknown, theme: Theme, context: RenderContext): Component {
	const title = stringArg(args, "title");
	const run = AGY_RUN_TITLE.exec(title)?.[1];
	const name = stringArg(args, "tool") || run || (/^mcp[_:-]/.test(title) ? title : "");
	if (/^mcp(?:__|:|[-_])/.test(name)) {
		return renderCallLine("MCP", oneLine(name.replace(/^mcp[_:-]+/, "")), theme, context);
	}
	const label = name ? AGY_TOOL_LABELS[name] ?? genericLabel(name) : "Tool";
	const detail = run || title === name ? "" : oneLine(title);
	return renderCallLine(label, detail || genericSummary(args), theme, context);
}

function renderAgyFileResult(
	toolName: string,
	result: TextResult,
	options: { expanded: boolean },
	theme: Theme,
	context: RenderContext,
): Component {
	const diffs = context.isPartial || context.isError ? [] : agyDetail(result, "diffs").filter(isAgyDiff);
	if (diffs.length === 0) return renderWriteEditResult(withoutAgyTimestamps(result), options, theme, context);

	const key = result.details as object;
	let summary = editSummaryCache.get(key);
	if (!summary) {
		summary = {
			added: 0,
			removed: 0,
			newFile: toolName === "agy_write" && diffs.every((diff) => diff.oldText === ""),
		};
		for (const diff of diffs) {
			const change = summarizeTextChange(splitTextLines(diff.oldText), splitTextLines(diff.newText), false);
			summary.added += change.added;
			summary.removed += change.removed;
		}
		editSummaryCache.set(key, summary);
	}

	const state = fileChangeState(context);
	state.callLine?.setSummary(summary);
	const summaryLine = diffSummaryLine(summary, theme);
	const header = !state.callLine && summaryLine ? branchLines([summaryLine], theme) : [];
	if (!options.expanded) return header.length ? previewComponent(header, context) : emptyText();

	const limit = expandedLimit(context.cwd);
	const lines: string[] = [];
	for (const diff of diffs) {
		if (lines.length > limit) break;
		if (diffs.length > 1) {
			lines.push(theme.fg("accent", stripAllTerminalControls(shortPath(context.cwd, diff.path))));
		}
		const rendered = renderDiff(generateDiffString(diff.oldText, diff.newText).diff, { filePath: diff.path });
		for (const line of rendered.split("\n", limit + 1)) lines.push(safeResultText(line));
	}
	return boundedPreview([...header, ...branchLines(lines, theme)], [], true, theme, context, header.length);
}

type AgyCallRenderer = (args: unknown, theme: Theme, context: RenderContext) => Component;
type AgyResultRenderer = (
	result: TextResult,
	options: { expanded: boolean },
	theme: Theme,
	context: RenderContext,
) => Component;

function agyAdapter(renderCall: AgyCallRenderer, renderResult: AgyResultRenderer): ToolRenderers {
	return {
		renderShell: "self",
		renderCall: renderCall as ToolRenderers["renderCall"],
		renderResult: renderResult as ToolRenderers["renderResult"],
	};
}

const agyCompactResult: AgyResultRenderer = (result, options, theme, context) =>
	renderBuiltinResult(withoutAgyTimestamps(result), options, theme, context);
const agyGenericResult: AgyResultRenderer = (result, options, theme, context) =>
	renderGenericResult(withoutAgyTimestamps(result), options, theme, context);

/** Compact adapters for the thin client's mirror tools; `agy_subagent` stays native. */
function agyRenderers(name: string, native: ToolRenderers | undefined): ToolRenderers | undefined {
	switch (name) {
		case "agy_read":
			return agyAdapter((args, theme, context) => {
				const path = stringArg(args, "path");
				let summary = path ? shortPath(context.cwd, path) : oneLine(stringArg(args, "title")) || "file";
				const line = numberArg(args, "line");
				const limit = numberArg(args, "limit");
				if (line !== undefined || limit !== undefined) {
					const range = [line !== undefined ? `offset=${line}` : "", limit !== undefined ? `limit=${limit}` : ""]
						.filter(Boolean)
						.join(", ");
					summary += ` (${range})`;
				}
				return renderCallLine("Read", summary, theme, context);
			}, agyCompactResult);
		case "agy_bash": {
			// agy also reports some non-shell tools (MCP calls) as `agy_bash` without a command.
			const shell = shellRenderers("Bash", "$");
			return agyAdapter(
				(args, theme, context) => stringArg(args, "command")
					? shell.renderCall!(args as never, theme, context as never)
					: renderAgyGenericCall(args, theme, context),
				(result, options, theme, context) => stringArg(context.args, "command")
					? renderShellResult(withoutAgyTimestamps(result), options, theme, context)
					: agyGenericResult(result, options, theme, context),
			);
		}
		case "agy_edit":
		case "agy_write": {
			const label = name === "agy_edit" ? "Edit" : "Write";
			return agyAdapter(
				(args, theme, context) => {
					const path = stringArg(args, "path") || stringArg(args, "title").replace(/^File\s+/, "");
					return renderFileChangeCall(label, { path }, theme, context);
				},
				(result, options, theme, context) => renderAgyFileResult(name, result, options, theme, context),
			);
		}
		case "agy_search":
			return agyAdapter((args, theme, context) => {
				const query = stringArg(args, "query");
				const path = stringArg(args, "path");
				let summary = query ? `"${oneLine(query, 48)}"` : oneLine(stringArg(args, "title")) || "...";
				if (path && path !== query) summary += ` in ${shortPath(context.cwd, path)}`;
				return renderCallLine("Search", summary, theme, context);
			}, agyCompactResult);
		case "agy_tool":
			return agyAdapter(renderAgyGenericCall, (result, options, theme, context) => {
				// Questions and answers stay readable: never fold them into the compact preview.
				if (agyDetail(result, "questions").length === 0 && stringArg(context.args, "tool") !== "ask_question") {
					return agyGenericResult(result, options, theme, context);
				}
				if (native?.renderResult) {
					return native.renderResult(result as never, options as never, theme, context as never);
				}
				const lines = expandedLines(result, expandedLimit(context.cwd)).map((line) => theme.fg("toolOutput", line));
				return boundedPreview(branchLines(lines, theme), [], true, theme, context);
			});
		default:
			return undefined;
	}
}

function registerToolRenderers(pi: ExtensionAPI): void {
	if (typeof pi.registerToolRenderer !== "function") return;
	pi.registerToolRenderer((name, next) => {
		const native = next();
		if (name === "agy_subagent") return native;
		const agy = agyRenderers(name, native);
		if (agy) return { ...native, ...agy };
		const builtIn = BUILT_IN_TOOL_RENDERERS[name];
		if (builtIn) return { ...native, ...builtIn };
		if (name === "codemode") return {
			...native,
			renderShell: "self",
			renderCall: renderCodemodeCall as ToolRenderers["renderCall"],
			renderResult: renderCodemodeResult as ToolRenderers["renderResult"],
		};
		if (name === "powershell") return { ...native, ...shellRenderers("PowerShell", "PS>") };
		// Without a definition Pi bypasses the component's renderer hooks on resume.
		if (native || keepsOwnRenderer(name) || SUBAGENT_HELPERS.has(name)) return native;
		return {
			renderShell: "self",
			renderCall: (args, theme, context) => renderCallLine(genericLabel(name), genericSummary(args), theme, context as RenderContext),
			renderResult: renderGenericResult as ToolRenderers["renderResult"],
		};
	});
}

const BUILT_IN_TOOL_NAMES = new Set(["read", "bash", "write", "edit", "find", "grep", "ls"]);
const SUBAGENT_TOOL_NAMES = new Set(["Agent", "subagent"]);
const SUBAGENT_HELPERS = new Set(["subagents_enable", "bg_wait", "subagent_supervisor", "contact_supervisor"]);
const NATIVE_RENDERER_TOOL_NAMES = new Set([...BUILT_IN_TOOL_NAMES, ...SUBAGENT_TOOL_NAMES]);

type ToolRenderer = (...args: never[]) => Component;
type RendererMethod = (this: { toolName?: unknown }) => ToolRenderer | undefined;
type ShellMethod = (this: { toolName?: unknown; cwd?: unknown }) => unknown;

interface GenericRendererPatchState {
	version: number;
	originalShell: ShellMethod;
	originalCall: RendererMethod;
	originalResult: RendererMethod;
	wrappedShell: ShellMethod;
	wrappedCall: RendererMethod;
	wrappedResult: RendererMethod;
}

function keepsOwnRenderer(name: string): boolean {
	return NATIVE_RENDERER_TOOL_NAMES.has(name) || name === "todo";
}

function isGenericRendererPatchState(value: unknown): value is GenericRendererPatchState {
	if (typeof value !== "object" || value === null) return false;
	const state = value as Partial<GenericRendererPatchState>;
	return (
		typeof state.version === "number" &&
		typeof state.originalShell === "function" &&
		typeof state.originalCall === "function" &&
		typeof state.originalResult === "function" &&
		typeof state.wrappedShell === "function" &&
		typeof state.wrappedCall === "function" &&
		typeof state.wrappedResult === "function"
	);
}

function patchUnknownToolRendering(): void {
	const prototype = ToolExecutionComponent.prototype as unknown as Record<PropertyKey, unknown>;
	const previous = prototype[GENERIC_RENDERER_PATCH];
	if (isGenericRendererPatchState(previous)) {
		const wrappersAreCurrent =
			prototype.getRenderShell === previous.wrappedShell &&
			prototype.getCallRenderer === previous.wrappedCall &&
			prototype.getResultRenderer === previous.wrappedResult;
		if (!wrappersAreCurrent || previous.version === GENERIC_RENDERER_PATCH_VERSION) return;
		prototype.getRenderShell = previous.originalShell;
		prototype.getCallRenderer = previous.originalCall;
		prototype.getResultRenderer = previous.originalResult;
	} else if (previous !== undefined) {
		// A legacy or foreign patch owns the prototype. A process restart will
		// install this version without stacking wrappers during hot reload.
		return;
	}

	const originalShellValue = prototype.getRenderShell;
	const originalCallValue = prototype.getCallRenderer;
	const originalResultValue = prototype.getResultRenderer;
	if (
		typeof originalShellValue !== "function" ||
		typeof originalCallValue !== "function" ||
		typeof originalResultValue !== "function"
	) return;

	const originalShell = originalShellValue as ShellMethod;
	const originalCall = originalCallValue as RendererMethod;
	const originalResult = originalResultValue as RendererMethod;

	const wrappedShell: ShellMethod = function (this: { toolName?: unknown; cwd?: unknown }) {
		const name = typeof this.toolName === "string" ? this.toolName : "tool";
		if (SUBAGENT_TOOL_NAMES.has(name)) return Reflect.apply(originalShell, this, []);
		if (name === "todo") return "self";

		// Fast path: tools already declaring renderShell: "self" avoid per-frame settings lookup.
		const nativeShell = Reflect.apply(originalShell, this, []);
		if (nativeShell === "self") return "self";
		if (usesTransparentToolShell(this.cwd)) return "self";
		if (NATIVE_RENDERER_TOOL_NAMES.has(name)) return nativeShell;

		const callRenderer = Reflect.apply(originalCall, this, []) as ToolRenderer | undefined;
		const resultRenderer = Reflect.apply(originalResult, this, []) as ToolRenderer | undefined;
		if (callRenderer || resultRenderer) return nativeShell;
		return "self";
	};

	const wrappedCall: RendererMethod = function (this: { toolName?: unknown }) {
		const name = typeof this.toolName === "string" ? this.toolName : "tool";
		const renderer = Reflect.apply(originalCall, this, []) as ToolRenderer | undefined;
		if (renderer) return renderer;
		if (keepsOwnRenderer(name)) return undefined;
		return (args: unknown, theme: Theme, context: RenderContext) =>
			renderCallLine(genericLabel(name), genericSummary(args), theme, context);
	};

	const wrappedResult: RendererMethod = function (this: { toolName?: unknown }) {
		const name = typeof this.toolName === "string" ? this.toolName : "tool";
		const renderer = Reflect.apply(originalResult, this, []) as ToolRenderer | undefined;
		if (renderer) return renderer;
		if (keepsOwnRenderer(name)) return undefined;
		return (result: TextResult, options: { expanded: boolean }, theme: Theme, context: RenderContext) =>
			renderGenericResult(result, options, theme, context);
	};

	prototype.getRenderShell = wrappedShell;
	prototype.getCallRenderer = wrappedCall;
	prototype.getResultRenderer = wrappedResult;
	Object.defineProperty(prototype, GENERIC_RENDERER_PATCH, {
		configurable: true,
		writable: true,
		value: {
			version: GENERIC_RENDERER_PATCH_VERSION,
			originalShell,
			originalCall,
			originalResult,
			wrappedShell,
			wrappedCall,
			wrappedResult,
		} satisfies GenericRendererPatchState,
	});
}

async function captureWriteSnapshot(filePath: string, cwd: string): Promise<WriteSnapshot> {
	const absPath = resolveToolPath(filePath, cwd);
	try {
		const info = await stat(absPath);
		if (!info.isFile()) return { existed: false, content: "" };
		if (info.size > MAX_WRITE_DIFF_BYTES) return { existed: true, content: "", tooLarge: true };
		return { existed: true, content: await readFile(absPath, "utf8") };
	} catch (error) {
		const code = (error as NodeJS.ErrnoException)?.code;
		if (code === "ENOENT" || code === "ENOTDIR") return { existed: false, content: "" };
		// Keep write usable when an existing file cannot be pre-read for diffing.
		return { existed: true, content: "", tooLarge: true };
	}
}

export default function (pi: ExtensionAPI): void {
	patchFirstMessageSpacing();
	patchUnknownToolRendering();
	patchAssistantThinking();
	registerToolRenderers(pi);

	const pendingWriteSnapshots = new Map<string, WriteSnapshot>();

	const rememberWriteSnapshot = (toolCallId: string, snapshot: WriteSnapshot) => {
		if (pendingWriteSnapshots.size >= MAX_PENDING_WRITE_SNAPSHOTS) {
			const oldest = pendingWriteSnapshots.keys().next().value;
			if (oldest !== undefined) pendingWriteSnapshots.delete(oldest);
		}
		pendingWriteSnapshots.set(toolCallId, snapshot);
	};

	pi.on("tool_call", async (event, ctx) => {
		if (event.toolName !== "write" || event.parentToolCallId) return;
		const fp = stringArg(event.input, "path");
		if (!fp) return;
		rememberWriteSnapshot(event.toolCallId, await captureWriteSnapshot(fp, ctx.cwd));
	});

	pi.on("tool_result", async (event) => {
		const snapshot = event.toolName === "write" ? pendingWriteSnapshots.get(event.toolCallId) : undefined;
		if (snapshot !== undefined) pendingWriteSnapshots.delete(event.toolCallId);

		if (event.isError || event.parentToolCallId || event.toolName !== "write") return;
		if (!snapshot || snapshot.tooLarge) return;

		const newContent = stringArg(event.input, "content");
		if (Buffer.byteLength(newContent, "utf8") > MAX_WRITE_DIFF_BYTES) return;

		const summary: DiffSummary = !snapshot.existed
			? { added: countTextLines(newContent), removed: 0, newFile: true }
			: snapshot.content === newContent
				? { added: 0, removed: 0, newFile: false }
				: summarizeTextChange(splitTextLines(snapshot.content), splitTextLines(newContent), false);

		return {
			details: withDiffSummary(event.details, summary),
		};
	});

	pi.on("session_start", async (_event, ctx) => {
		stopShellTimers();
		pendingWriteSnapshots.clear();
		refreshSettingsCache(ctx.cwd);
		installPromptFrame(ctx);
		configureMinimalUi(ctx);
	});
	pi.on("before_agent_start", async (_event, ctx) => {
		refreshSettingsCache(ctx.cwd);
		configureMinimalUi(ctx);
	});
	pi.on("agent_start", async (_event, ctx) => {
		configureMinimalUi(ctx);
	});
	pi.on("turn_start", async (_event, ctx) => {
		refreshSettingsCache(ctx.cwd);
		configureMinimalUi(ctx);
	});
	pi.on("session_shutdown", () => {
		stopShellTimers();
		pendingWriteSnapshots.clear();
		thinkingRuntime.getTheme = undefined;
	});
	pi.on("agent_end", async (_event, ctx) => {
		stopShellTimers();
		pendingWriteSnapshots.clear();
		if (!ctx.hasUI) return;
		ctx.ui.setWorkingVisible(false);
	});
}
