import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
	AssistantMessageComponent, CustomEditor, InteractiveMode, Theme, ToolExecutionComponent,
	createReadToolDefinition, createBashToolDefinition, createPowerShellToolDefinition, createEditToolDefinition,
	createWriteToolDefinition, createGrepToolDefinition, createFindToolDefinition, createLsToolDefinition,
} from "@earendil-works/pi-coding-agent";
import {
	CURSOR_MARKER,
	Editor,
	getCapabilities,
	getKeybindings,
	setKeybindings,
	KeybindingsManager,
	setCapabilities,
	stripTerminalSequences,
	Container,
	Text,
	visibleWidth,
	type Component,
} from "@earendil-works/pi-tui";
import { getEditorTheme, initTheme, theme } from "../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js";
import { createCodemodeToolDefinition } from "../node_modules/@earendil-works/pi-coding-agent/dist/extensions/codemode/tool.js";
import type { ToolRenderers, ToolRendererResolver } from "@earendil-works/pi-coding-agent";

initTheme("dark", false);
const nativeThinkingColor = theme.getFgAnsi("thinkingText");
const testKeybindings = new KeybindingsManager({ "app.tools.expand": { defaultKeys: "ctrl+o" } });
setKeybindings(testKeybindings);
const testPng = "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGP4z8AARAwQCgAf7gP9i18U1AAAAABJRU5ErkJggg==";

type ToolDefinition = {
	name: string;
	label: string;
	description: string;
	parameters: unknown;
	renderShell?: "default" | "self";
	execute?: (...args: unknown[]) => Promise<Record<string, unknown>>;
	[key: string]: unknown;
};

class FakeEventBus extends Map<string, Array<(...args: unknown[]) => unknown>> {
	on(name: string, handler: (data: unknown) => unknown): () => void {
		const handlers = this.get(name) ?? [];
		handlers.push(handler);
		this.set(name, handlers);
		return () => {
			const current = this.get(name);
			if (!current) return;
			const index = current.indexOf(handler);
			if (index >= 0) current.splice(index, 1);
		};
	}

	emit(name: string, data: unknown): void {
		for (const handler of this.get(name) ?? []) void handler(data);
	}
}

class FakePi {
	tools = new Map<string, ToolDefinition>();
	renderers: ToolRendererResolver[] = [];
	messageRenderers = new Map<string, unknown>();
	events = new FakeEventBus();
	commands: Array<{ name: string; source: string; sourceInfo: { path: string; baseDir?: string } }> = [];

	registerTool(definition: ToolDefinition): void {
		this.tools.set(definition.name, definition);
	}

	registerToolRenderer(resolver: ToolRendererResolver): void {
		this.renderers.push(resolver);
	}

	resolveRenderers(name: string, base: ToolRenderers | undefined): ToolRenderers | undefined {
		const resolve = (index: number): ToolRenderers | undefined => this.renderers[index]
			? this.renderers[index](name, () => resolve(index + 1)) : base;
		return resolve(0);
	}

	registerMessageRenderer(name: string, renderer: unknown): void {
		this.messageRenderers.set(name, renderer);
	}

	registerCommand(): void {}
	registerShortcut(): void {}
	getCommands() { return this.commands; }

	on(name: string, handler: (...args: unknown[]) => unknown): void {
		this.events.on(name, handler);
	}
}

const fakePi = new FakePi();
const extension = await import("../extensions/index.ts");
extension.default(fakePi as never);

const width = 120;
const cwd = process.cwd();
const fakeUi = { requestRender() {} };

function plain(lines: string[]): string {
	return stripAnsi(lines.join("\n"));
}

function stripAnsi(s: string): string {
	return s.replace(/\x1b\[[0-9;]*m/g, "");
}

function ensureArray(output: string[] | string): string[] {
	return Array.isArray(output) ? output : [output];
}

function assert(condition: unknown, message: string): asserts condition {
	if (!condition) throw new Error(message);
}

function assertTextStartsAtColumnZero(lines: string[], text: string): void {
	const line = lines.find((candidate) => candidate.includes(text));
	assert(line, `rendered text was missing: ${text}`);
	const textIndex = line.indexOf(text);
	assert(
		visibleWidth(line.slice(0, textIndex)) === 0,
		`rendered text had left padding: ${text}`,
	);
}

function nativeBuiltIn(name: string, targetCwd = cwd): ToolDefinition | undefined {
	switch (name) {
		case "read": return createReadToolDefinition(targetCwd) as unknown as ToolDefinition;
		case "bash": return createBashToolDefinition(targetCwd) as unknown as ToolDefinition;
		case "write": return createWriteToolDefinition(targetCwd) as unknown as ToolDefinition;
		case "edit": return createEditToolDefinition(targetCwd) as unknown as ToolDefinition;
		case "grep": return createGrepToolDefinition(targetCwd) as unknown as ToolDefinition;
		case "find": return createFindToolDefinition(targetCwd) as unknown as ToolDefinition;
		case "ls": return createLsToolDefinition(targetCwd) as unknown as ToolDefinition;
		default: return undefined;
	}
}

function resolvedBuiltIn(name: string, targetCwd = cwd): ToolDefinition | undefined {
	const native = nativeBuiltIn(name, targetCwd);
	if (!native) return undefined;
	const renderers = fakePi.resolveRenderers(name, native as unknown as ToolRenderers);
	return { ...native, ...renderers } as ToolDefinition;
}

async function executeBuiltInWithHooks(
	name: string,
	toolCallId: string,
	args: Record<string, unknown>,
	ctx: Record<string, unknown>,
	options: { parentToolCallId?: string } = {},
): Promise<Record<string, unknown>> {
	const targetCwd = typeof ctx.cwd === "string" ? ctx.cwd : cwd;
	const native = nativeBuiltIn(name, targetCwd);
	assert(native?.execute, `missing native execute for ${name}`);
	const callEvent = {
		type: "tool_call",
		toolName: name,
		toolCallId,
		...(options.parentToolCallId ? { parentToolCallId: options.parentToolCallId } : {}),
		input: args,
	};
	for (const handler of fakePi.events.get("tool_call") ?? []) {
		await handler(callEvent, ctx);
	}
	const result = await native.execute(toolCallId, args, ctx.signal, undefined, ctx);
	let details = result.details;
	const resultEvent = {
		type: "tool_result",
		toolName: name,
		toolCallId,
		...(options.parentToolCallId ? { parentToolCallId: options.parentToolCallId } : {}),
		input: args,
		content: result.content,
		details,
		isError: false,
	};
	for (const handler of fakePi.events.get("tool_result") ?? []) {
		const hookResult = await handler(resultEvent, ctx) as { details?: unknown } | undefined;
		if (hookResult?.details !== undefined) {
			details = hookResult.details;
			resultEvent.details = details;
		}
	}
	return { ...result, details };
}

function toolComponent(
	name: string,
	args: Record<string, unknown>,
	result: Record<string, unknown>,
	definition: ToolDefinition | undefined = resolvedBuiltIn(name),
	componentCwd = cwd,
): ToolExecutionComponent {
	const component = new ToolExecutionComponent(
		name,
		`test-${name}`,
		args,
		{ showImages: false },
		definition as never,
		fakeUi as never,
		componentCwd,
	);
	component.markExecutionStarted();
	component.setArgsComplete();
	component.updateResult(result as never, false);
	return component;
}

// A real /reload evaluates a NEW module, not just its default export again.
for (const reload of [1, 2]) {
	const wrapper = AssistantMessageComponent.prototype.updateContent;
	const fresh = await import(`../extensions/index.ts?thinking-reload-test=${reload}`);
	assert(fresh.default !== extension.default, "reload test reused the original module");
	const reloadedPi = new FakePi();
	fresh.default(reloadedPi as never);
	assert(AssistantMessageComponent.prototype.updateContent === wrapper, "reload stacked thinking wrappers");
	const context = {
		hasUI: true, cwd,
		ui: { theme, setWorkingIndicator() {}, setWorkingMessage() {}, setWorkingVisible() {} },
	};
	for (const handler of reloadedPi.events.get("agent_start") ?? []) await handler({}, context);
	const message = {
		role: "assistant", timestamp: 98765, provider: "test", model: "test", stopReason: "stop",
		content: [{ type: "thinking", thinking: "**one**\ntwo\nthree\nfour\nfive\nsix" }],
	};
	const component = new AssistantMessageComponent(message as never, true);
	const collapsed = plain(ensureArray(component.render(width)));
	assert(collapsed.includes("Thinking...") && !collapsed.includes("one") && !collapsed.includes("six"), `fresh module did not render static Thinking... label: ${collapsed}`);
	assert(!collapsed.includes("took "), "reload displayed thinking duration");
	console.log(`OK  thinking: fresh module reload ${reload} keeps static Thinking... label and shared theme`);
}


// Built-in tools are adapted via Pi's public registerToolRenderer API without
// re-registering or overwriting Pi's native tool definitions or active loadout.
for (const name of ["read", "bash", "grep", "find", "ls", "write", "edit"]) {
	assert(!fakePi.tools.has(name), `built-in tool should not be re-registered via registerTool: ${name}`);
	const native = nativeBuiltIn(name)!;
	const adapter = fakePi.resolveRenderers(name, native as unknown as ToolRenderers);
	const resolved = { ...native, ...adapter } as ToolDefinition;
	assert(resolved.renderShell === "self", `${name} did not install self-rendered shell`);
	assert(typeof resolved.renderCall === "function" && typeof resolved.renderResult === "function", `${name} missing renderers`);
	assert(resolved.execute === native.execute, `${name} executor was replaced`);
	for (const field of ["description", "promptSnippet", "promptGuidelines", "outputSchema", "constrainedSampling", "executionMode", "exposure"]) {
		assert(JSON.stringify(resolved[field]) === JSON.stringify(native[field]), `${name} lost native ${field}`);
	}
	assert(typeof resolved.prepareArguments === typeof native.prepareArguments, `${name} lost argument preparation`);
}
console.log("OK  built-in renderers: all 7 built-ins use registerToolRenderer without overwriting native definitions");

// Native Bash environment and read image limits remain intact with compact renderers.
{
	const dir = mkdtempSync(join(tmpdir(), "pi-cc-context-test-"));
	try {
		const context = { cwd: dir, thinkingLevel: "medium", model: { id: "test-model", provider: "test-provider", input: ["text"] },
			sessionManager: { getSessionId: () => "test-session", getSessionFile: () => undefined } };
		const command = "node -e 'process.stdout.write(JSON.stringify({session:process.env.PI_SESSION_ID,model:process.env.PI_MODEL,provider:process.env.PI_PROVIDER,level:process.env.PI_REASONING_LEVEL}))'";
		const bash = resolvedBuiltIn("bash", dir)!;
		const result = await bash.execute!("context-bash", { command }, undefined, undefined, context);
		const text = (result.content as Array<{ text?: string }>)[0].text!;
		assert(text === JSON.stringify({ session: "test-session", model: "test-model", provider: "test-provider", level: "medium" }), "Bash lost session/model context");
		assert((result.structuredContent as { output?: string }).output === text, "Bash lost structured output");
		const path = join(dir, "image.png");
		writeFileSync(path, Buffer.from(testPng, "base64"));
		const read = resolvedBuiltIn("read", dir)!;
		const image = await read.execute!("context-read", { path }, undefined, undefined, context);
		assert((image.details as { imageUnsupportedByModel?: string }).imageUnsupportedByModel === context.model.id, "read lost non-vision model context");
		const component = toolComponent("read", { path }, image);
		for (const expanded of [false, true]) {
			component.setExpanded(expanded);
			const output = plain(component.render(width));
			assert(output.includes("image.png") && output.includes("test-model does not support images"), "read hid the image filename or model warning");
		}
		const resized = await read.execute!("context-resize", { path }, undefined, undefined, {
			...context, model: { ...context.model, input: ["text", "image"], inputLimits: { images: { resize: { maxBytes: 1 } } } },
		});
		assert(!(resized.content as Array<{ type: string }>).some((block) => block.type === "image"), "read ignored the model image size limit");
		assert((image.structuredContent as { type?: string }).type === "image", "read lost its programmatic image result");
		console.log("OK  execution context: Bash environment, read model/image limits and structured results");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

// Hidden images remain visible as a count outside the text preview budget.
{
	const caps = getCapabilities();
	try {
		for (const name of ["read", "mcp__images__render"]) {
			const definition = resolvedBuiltIn(name) ?? { name, label: name, description: "test", parameters: {} };
			const result = { content: [{ type: "image", data: testPng, mimeType: "image/png" }, { type: "image", data: testPng, mimeType: "image/png" }] };
			const original = JSON.stringify(result);
			const component = toolComponent(name, {}, result, definition);
			setCapabilities({ ...caps, images: null });
			for (const text of ["", "one\ntwo\nthree\nfour\nfive"]) {
				component.updateResult({ ...result, content: [...result.content, { type: "text", text }] } as never, false);
				for (const expanded of [false, true]) {
					component.setExpanded(expanded);
					assert(plain(component.render(width)).includes("2 images"), `${name} hid disabled images`);
					component.setShowImages(true);
					assert(plain(component.render(width)).includes("2 images"), `${name} hid images in an unsupported terminal`);
					setCapabilities({ ...caps, images: "kitty" });
					component.invalidate();
					assert(!plain(component.render(width)).includes("2 images"), `${name} duplicated visible images`);
					assert((component as unknown as { imageComponents: Component[] }).imageComponents.length === 2, `${name} lost native image components`);
					component.setShowImages(false);
					assert(plain(component.render(width)).includes("2 images"), `${name} hid images when toggled off`);
					setCapabilities({ ...caps, images: null });
				}
			}
			for (const isError of [false, true]) {
				for (const partial of [false, true]) {
					component.updateResult({ ...result, isError } as never, partial);
					for (const expanded of [false, true]) {
						component.setExpanded(expanded);
						assert(plain(component.render(width)).includes("2 images"), `${name} hid images in partial/error results`);
						assert(component.render(12).every((line) => visibleWidth(line) <= 12), `${name} image notice overflowed narrow width`);
					}
				}
			}
			assert(JSON.stringify(result) === original, "image rendering changed result content");
		}
		console.log("OK  hidden images: read/MCP counts outside previews, native display and toggles preserved");
	} finally {
		setCapabilities(caps);
	}
}

// Expansion hints follow custom bindings, including an unbound action.
{
	const previous = getKeybindings();
	try {
		for (const keys of [["ctrl+e"], []]) {
			setKeybindings(new KeybindingsManager({ "app.tools.expand": { defaultKeys: "ctrl+o" } }, { "app.tools.expand": keys }));
			const output = "one\ntwo\nthree\nfour";
			const read = toolComponent("read", { path: "test.txt" }, { content: [{ type: "text", text: output }] });
			const native = createCodemodeToolDefinition();
			const definition = { ...native, ...fakePi.resolveRenderers("codemode", native) };
			const code = toolComponent("codemode", { code: "text(1)" }, { content: [{ type: "text", text: output }], details: { calls: [0, 1, 2, 3].map((index) => ({ id: String(index), name: "read", args: "{}", status: "ok" })) } }, definition as never);
			for (const component of [read, code]) {
				const rendered = plain(component.render(width));
				assert(!rendered.includes("ctrl+o"), "preview hardcoded the default expand key");
				assert(keys.length === 0 ? !rendered.includes("to expand") : rendered.includes("ctrl+e to expand"), "preview did not follow the effective expand binding");
			}
		}
		console.log("OK  expand hints: custom and unbound keys follow host configuration");
	} finally {
		setKeybindings(previous);
	}
}

// Write/edit display only compact +N -N summaries (no diff body); errors and fallback text obey preview limits.
{
	const dir = mkdtempSync(join(tmpdir(), "pi-cc-diff-limit-"));
	try {
		mkdirSync(join(dir, ".pi"));
		writeFileSync(join(dir, ".pi", "settings.json"), JSON.stringify({ expandedPreviewMaxLines: 2 }));
		const text = Array.from({ length: 10 }, (_, index) => `+body-line-${index}`).join("\n");
		for (const name of ["write", "edit"]) {
			for (const result of [
				{ content: [{ type: "text", text }] },
				{ content: [{ type: "text", text }], isError: true },
			]) {
				const component = toolComponent(name, { path: "test.txt" }, result, resolvedBuiltIn(name), dir);
				component.setExpanded(true);
				const rendered = plain(component.render(width));
				assert(rendered.includes("body-line-0") && rendered.includes("body-line-1"), `${name} dropped fallback/error prefix`);
				assert(!rendered.includes("body-line-2") && rendered.includes("…"), `${name} ignored the expanded preview limit`);
				assert(component.render(20).every((line) => visibleWidth(line) <= 20), `${name} exceeded narrow width`);
			}
			for (const result of [
				{ content: [], details: { diff: text, piCcTools: { diffSummary: { added: 10, removed: 0, newFile: false } } } },
				{ content: [], details: { diff: text } },
			]) {
				const component = toolComponent(name, { path: "test.txt" }, result, resolvedBuiltIn(name), dir);
				for (const expanded of [false, true]) {
					component.setExpanded(expanded);
					const lines = ensureArray(component.render(width)).filter((line) => stripAnsi(line).trim().length > 0);
					const rendered = plain(lines);
					assert(lines.length === 1, `${name} should render as a single line, got ${lines.length}: ${rendered}`);
					assert(rendered.includes("(+10)"), `${name} dropped inline diff summary: ${rendered}`);
					assert(!rendered.includes("body-line-0"), `${name} unexpectedly rendered code diff body`);
					assert(component.render(20).every((line) => visibleWidth(line) <= 20), `${name} exceeded narrow width`);
				}
			}
		}
		console.log("OK  write/edit summary-only: shows +N -N without diff body; errors/fallback obey limits");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

// Codemode only replaces presentation; execution and loadout metadata stay native.
{
	const native = createCodemodeToolDefinition();
	const adapter = fakePi.resolveRenderers("codemode", native);
	assert(adapter?.renderShell === "self", "codemode did not install its compact renderer");
	assert(fakePi.resolveRenderers("Agent", native) === native, "codemode resolver changed another tool");
	assert(!fakePi.tools.has("codemode"), "codemode executor was re-registered");
	const definition = { ...native, ...adapter };
	assert(definition.execute === native.execute && definition.prepareLoadout === native.prepareLoadout,
		"codemode renderer changed execution metadata");
	const component = new ToolExecutionComponent("codemode", "code-test", {
		code: "// @options: { timeout: 1000 }\nconst values = await Promise.all(tasks);\ntext(values);",
	}, { showImages: false }, definition, fakeUi as never, cwd);
	component.markExecutionStarted();
	component.setArgsComplete();
	component.updateResult({ content: [], details: { calls: [
		{ id: "1", name: "read", args: '{"path":"README.md"}', status: "running" },
	] } } as never, true);
	const pending = plain(component.render(width));
	assert(pending.includes("○ Codemode") && pending.includes("○ read"), "codemode lost nested progress");
	assert(!pending.includes("text(values)"), "collapsed codemode leaked the full script");
	const result = {
		content: [
			{ type: "text", text: "Script completed\nWall time 0.3 seconds\nOutput:\n" },
			{ type: "text", text: "==> text 1/2 <==\nfirst\n==> text 2/2 <==\nsecond\n<console_output>\nlog\n</console_output>" },
		],
		details: { calls: [
			{ id: "0", name: "failed-first", args: "{}", status: "error", error: "denied" },
			{ id: "1", name: "read", args: "{}", status: "ok", durationMs: 100 },
			{ id: "2", name: "models.classify", args: "{}", status: "ok", cost: 0.002 },
			{ id: "3", name: "last", args: "{}", status: "cancelled" },
		], fullOutputPath: "/tmp/full-output.txt" }, durationMs: 1234,
	};
	const original = JSON.stringify(result);
	component.updateResult(result as never, false);
	const collapsed = plain(component.render(width));
	assert(collapsed.includes("4 calls") && collapsed.includes("1 failed") && collapsed.includes("1 cancelled"), "codemode hid failed/cancelled calls");
	assert(collapsed.includes("took 1.2s") && collapsed.includes("$0.0020"), "codemode lost time/cost");
	assert(collapsed.includes("Full output: /tmp/full-output.txt"), "codemode lost its truncation path");
	assert(!collapsed.includes("Script completed") && !collapsed.includes("Wall time"), "codemode leaked its wrapper header");
	component.setExpanded(true);
	const expanded = plain(component.render(width));
	for (const text of ["text(values)", "failed-first", "denied", "==> text 1/2 <==", "==> text 2/2 <==", "<console_output>", "</console_output>"]) {
		assert(expanded.includes(text), `expanded codemode lost ${text}`);
	}
	assert(JSON.stringify(result) === original, "codemode mutated the tool result");
	for (const columns of [12, 40, 120]) {
		assert(component.render(columns).every((line) => visibleWidth(line) <= columns), "codemode overflowed terminal width");
	}
	component.setExpanded(false);
	component.updateResult({ isError: true, content: [
		{ type: "text", text: "Script failed\nWall time 0.1 seconds\nOutput:\n" },
		{ type: "text", text: "earlier output\nScript error:\nactual failure\nstack trace" },
	], details: { calls: [] } } as never, false);
	assert(plain(component.render(width)).includes("actual failure"), "codemode hid the real script error");
	assert(!plain(component.render(width)).includes("stack trace"), "collapsed codemode showed the full error");
	component.updateResult({ isError: true, content: [{ type: "text", text: "Invalid timeout" }] } as never, false);
	assert(plain(component.render(width)).includes("Invalid timeout"), "codemode hid rejected input");
	component.updateResult({ content: [{ type: "image", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l9sAAAAASUVORK5CYII=", mimeType: "image/png" }], details: { calls: [] } } as never, false);
	assert(plain(component.render(width)).includes("1 image"), "codemode hid image-only output with images disabled");
	const caps = getCapabilities();
	try {
		setCapabilities({ ...caps, images: null });
		component.setShowImages(true);
		assert(plain(component.render(width)).includes("1 image"), "codemode hid an image in a terminal without image support");
		setCapabilities({ ...caps, images: "kitty" });
		component.setShowImages(true);
		assert((component as unknown as { imageComponents: Component[] }).imageComponents.length === 1, "codemode bypassed Pi's native image component");
	} finally {
		setCapabilities(caps);
		component.setShowImages(false);
	}
	component.updateResult({ content: [], details: { calls: [] } } as never, false);
	assert(plain(component.render(width)).includes("Codemode"), "empty codemode disappeared");
	// Exercise the actual 1.11 sandbox's output contract without tools, providers or network.
	const actual = await native.execute("format-contract", {
		code: 'text("first"); text("second"); console.log("log"); return "third";',
	}, undefined, undefined, undefined as never);
	component.updateResult(actual as never, false);
	component.setExpanded(true);
	const actualOutput = plain(component.render(width));
	assert(actualOutput.includes("==> text 1/3 <==") && actualOutput.includes("==> text 3/3 <=="), "real codemode text items lost their boundaries");
	assert(actualOutput.includes("<console_output>\n") && actualOutput.includes("log"), "real codemode console output was lost");
	const failed = await native.execute("error-contract", { code: 'text("before"); throw new Error("sandbox failure");' }, undefined, undefined, undefined as never);
	component.setExpanded(false);
	component.updateResult(failed as never, false);
	assert(plain(component.render(width)).includes("sandbox failure"), "real codemode error was hidden");
	console.log("OK  codemode: compact progress, real output boundaries, errors, images, metadata and width");
}

// Expanded code/output is bounded by visual rows; footer paths are never dropped by the cap.
{
	const dir = mkdtempSync(join(tmpdir(), "pi-cc-codemode-limit-"));
	try {
		mkdirSync(join(dir, ".pi"));
		writeFileSync(join(dir, ".pi", "settings.json"), JSON.stringify({ expandedPreviewMaxLines: 4 }));
		const native = createCodemodeToolDefinition();
		const definition = { ...native, ...fakePi.resolveRenderers("codemode", native) };
		const component = toolComponent("codemode", { code: "x".repeat(1000) }, {
			content: [{ type: "text", text: `{"data":"${"y".repeat(1000)}"}` }],
			details: { calls: [], fullOutputPath: "/tmp/a-long-output-filename.txt" },
		}, definition as never, dir);
		component.setExpanded(true);
		const output = plain(component.render(30));
		assert(output.includes("preview limit"), "codemode ignored the expanded visual-row cap");
		assert(output.replace(/\s+/g, "").includes("/tmp/a-long-output-filename.txt"), "expanded codemode clipped its full-output path");
		assert(output.split("\n").length < 20, "expanded long JSON filled the screen despite the configured cap");
		component.setExpanded(false);
		const short = component.render(30);
		assert(short.every((line) => visibleWidth(line) <= 30), "collapsed long JSON overflowed its width");
		component.updateResult({ content: [{ type: "text", text: "tab\t中文" }] } as never, false);
		assert(!component.render(30).join("\n").includes("\t"), "codemode emitted terminal-positioning tabs");
		console.log("OK  codemode limit: long JSON/code capped, full-output footer preserved");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

// Subagent tools and notifications retain their native presentation.
{
	const native = { renderCall: () => new Text("native call", 0, 0), renderResult: () => new Text("native result", 0, 0) };
	for (const name of ["Agent", "subagent", "subagents_enable", "bg_wait", "subagent_supervisor", "contact_supervisor"]) {
		assert(fakePi.resolveRenderers(name, native) === native, `${name} native renderers were replaced`);
		assert(fakePi.resolveRenderers(name, undefined) === undefined, `${name} adapter was registered`);
		assert(!fakePi.tools.has(name), `${name} executor was registered`);
	}
	assert(fakePi.messageRenderers.size === 0, "subagent notification adapter was registered");
	console.log("OK  subagents: native renderers preserved, no tool or notification adapters");
}

// A resumed call may have no definition, in which case Pi skips component hooks.
{
	for (const name of ["tool_search", "missing_custom", "mcp__offline__lookup"]) {
		const resolved = fakePi.resolveRenderers(name, undefined);
		assert(resolved?.renderShell === "self", `${name} has no history renderer`);
		const component = toolComponent(name, { query: "needle" }, {
			content: [{ type: "text", text: "one\n \n two" }, { type: "text", text: "three\nfour\nfive" }],
			details: { fullOutputPath: "/tmp/restored.txt" },
		}, resolved as never);
		const collapsed = plain(component.render(width));
		assert(collapsed.includes("needle") && collapsed.includes("│  two") && collapsed.includes("+2 lines"), `${name} lost preview or indentation`);
		assert(!collapsed.includes("four") && collapsed.includes("/tmp/restored.txt"), `${name} lost the collapsed output path`);
		component.setExpanded(true);
		assert(plain(component.render(width)).includes("│ five"), `${name} did not expand`);
	}
	console.log("OK  restored tools: search, missing custom and offline MCP results");
}

// PowerShell shares the shell presentation without activating a tool on this host.
{
	const native = createPowerShellToolDefinition(cwd);
	const resolved = fakePi.resolveRenderers("powershell", native);
	assert(!fakePi.tools.has("powershell") && native.execute === (resolved as typeof native).execute, "PowerShell execution changed");
	const component = toolComponent("powershell", { command: "Get-Date", timeout: 5 }, {
		content: [{ type: "text", text: "one\ntwo\nthree\nfour" }], durationMs: 1250,
		details: { fullOutputError: "disk full" },
	}, resolved as never);
	const output = plain(component.render(width));
	assert(output.includes("PowerShell PS> Get-Date (timeout 5s)") && output.includes("took 1.3s"), "PowerShell lost command or duration");
	assert(output.includes("disk full") && !output.includes("four"), "shell hid the output-file failure");
	for (const event of ["agent_end", "session_shutdown"]) {
		const state: Record<string, unknown> = {};
		const context = { cwd, isPartial: true, executionStarted: true, state, invalidate() {} };
		resolved!.renderCall!({}, theme, context as never);
		const live = resolved!.renderResult!({ content: [{ type: "text", text: "one\ntwo" }, { type: "text", text: "three\n\nfour\n" }], details: {} },
			{ expanded: false, isPartial: true }, theme, context as never);
		assert(plain(live.render(width)).includes("│ two\n│ three\n│ four") && state.interval, "live shell tail or timer missing");
		for (const handler of fakePi.events.get(event) ?? []) await handler({}, { hasUI: false });
		assert(!state.interval, `${event} leaked the shell timer`);
	}
	console.log("OK  PowerShell: native executor, live tail, duration, save errors and timer cleanup");
}

{
	const dir = mkdtempSync(join(tmpdir(), "pi-cc-rows-"));
	try {
		mkdirSync(join(dir, ".pi"));
		writeFileSync(join(dir, ".pi", "settings.json"), JSON.stringify({ expandedPreviewMaxLines: 3 }));
		for (const name of ["read", "bash", "write", "edit", "custom"]) {
			const definition = resolvedBuiltIn(name) ?? fakePi.resolveRenderers(name, undefined);
			const text = "中文abc".repeat(20_000);
			const isFileChange = name === "write" || name === "edit";
			const component = toolComponent(name, {}, {
				content: [{ type: "text", text }], details: isFileChange ? undefined : { fullOutputPath: "/tmp/out" },
			}, definition as never, dir);
			component.setExpanded(true);
			const lines = component.render(40);
			assert(lines.filter((line) => line.includes("中文")).length === 3 && plain(lines).includes("preview limit"), `${name} did not bound visual rows`);
			assert(lines.every((line) => visibleWidth(line) <= 40), `${name} exceeded the available width`);
			assert(isFileChange || plain(lines).includes("/tmp/out"), `${name} clipped the output path`);
			assert(component.render(40) === lines, `${name} rebuilt unchanged lines`);
		}
		console.log("OK  expanded output: bounded long lines, footer, narrow width and redraw cache");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

// Successful results show a width-bounded 3-line head preview in collapsed mode;
// Ctrl+O still expands the full result.
{
	const component = toolComponent("read", { path: "src/index.ts" }, {
		content: [{ type: "text", text: "line one\n\nline two\n   \nline three\nline four\nline five\nline six\nline seven" }],
	});
	const collapsed = plain(component.render(width));
	assert(collapsed.includes("● Read src/index.ts"), "collapsed read call style changed");
	assert(collapsed.includes("│ line one"), "collapsed preview did not show head lines");
	assert(collapsed.includes("│ line one\n│ line two\n│ line three"), "collapsed preview stopped before 3 lines");
	assert(!collapsed.includes("line four"), "collapsed preview exceeded 3 lines");
	assert(collapsed.split("\n").includes("  … +4 lines (ctrl+o to expand)"), "collapsed preview missing truncation hint");

	component.setExpanded(true);
	const expanded = plain(component.render(width));
	assert(expanded.includes("│ line one"), "expanded result did not keep branch styling");
	assert(expanded.split("\n").map((line) => line.trimEnd()).join("\n").includes("│ line six\n│ line seven"), "expanded result did not include tail lines");
	console.log("OK  built-in renderer: collapsed 3-line preview + styled expanded result");
}

// Bash partial results show a width-bounded 3-line tail preview and elapsed
// time, then clear the live timer and retain a compact duration on completion.
{
	const definition = resolvedBuiltIn("bash");
	assert(definition, "missing bash definition");
	const component = new ToolExecutionComponent(
		"bash",
		"test-partial-bash",
		{ command: "printf hello" },
		{ showImages: false },
		definition as never,
		fakeUi as never,
		cwd,
	);
	component.markExecutionStarted();
	component.setArgsComplete();
	component.updateResult({
		content: [{ type: "text", text: "line one\nline two\nline three\nline four\nline five\n\nline six\n   \nline seven with a deliberately long suffix that must be clipped at narrow terminal widths" }],
	} as never, true);
	const live = plain(component.render(width));
	const narrow = ensureArray(component.render(36));
	component.updateResult({ content: [{ type: "text", text: "done" }] } as never, false);
	const completed = plain(component.render(width));

	assert(live.includes("○ Bash $ printf hello"), "pending call did not use pending status dot");
	assert(/\(\d+\.\d+s\)/.test(live), "pending bash call did not show elapsed time");
	assert(live.split("\n").includes("  …"), "live bash preview did not mark hidden earlier output");
	assert(live.includes("line five"), "live bash preview omitted the tail");
	assert(!live.includes("line four"), "live bash preview exceeded 3 lines");
	assert(narrow.every((line) => visibleWidth(line) <= 36), "live bash preview exceeded render width");
	assert(/^  took \d+\.\d+s$/m.test(completed), "completed bash result did not retain duration");
	console.log("OK  bash renderer: live 3-line tail + elapsed/took timing");
}

// Pi 1.11 records execution time on final results, including resumed history.
{
	for (const started of [false, true]) {
		const component = new ToolExecutionComponent(
			"bash", `recorded-duration-${started}`, { command: "echo done" },
			{ showImages: false }, resolvedBuiltIn("bash") as never, fakeUi as never, cwd,
		);
		if (started) component.markExecutionStarted();
		component.setArgsComplete();
		component.updateResult({ content: [{ type: "text", text: "done" }], durationMs: 1234 } as never, false);
		assert(plain(component.render(width)).includes("took 1.2s"), "bash ignored recorded duration");
	}
	const empty = toolComponent("bash", { command: "true" }, { content: [], durationMs: 0 });
	assert(plain(empty.render(width)).includes("took 0.0s"), "empty bash output lost recorded duration");
	console.log("OK  bash duration: recorded time wins for live, history and empty results");
}

// Result text is untrusted terminal input. Check raw rendered bytes (not just
// visible text), across streaming, completed, expanded, error and generic paths.
{
	const controls = [
		"\x1b[1A\x1b[2K", "\x1b[?25l\x1b[2J", "\x9b1A\x9b2K",
		"\x1b]0;hidden-title\x07", "\x1b]52;c;hidden-clipboard\x1b\\",
		"\x9d0;hidden-title\x9c", "\x1bP hidden-dcs\x1b\\",
		"\x1b_hidden-apc\x1b\\", "\x1b^hidden-pm\x1b\\",
		"\x1b7\x1b8\x1bM\x1bc\x1b(B", "\x00\x07\x08\x0b\x0c\x0e\x0f\x7f\x85",
	];
	const text = `\x1b[38;2;12;34;56mcolored\x1b[0m${controls.join("")} ordinary 中文\nlast line`;
	const cases: Array<[string, Record<string, unknown>, ToolDefinition | undefined]> = [
		["bash", { command: "test-output" }, resolvedBuiltIn("bash")],
		["read", { path: "test.txt" }, resolvedBuiltIn("read")],
		["mcp__demo__safe", {}, { name: "mcp__demo__safe", label: "safe", description: "test", parameters: {} }],
	];
	for (const [name, args, definition] of cases) {
		for (const isError of [false, true]) {
			const result = { content: [{ type: "text", text }], isError };
			const original = JSON.stringify(result);
			const component = toolComponent(name, args, result, definition);
			for (const partial of [true, false]) {
				component.updateResult(result as never, partial);
				for (const expanded of [false, true]) {
					component.setExpanded(expanded);
					for (const renderWidth of [60, 120]) {
						const output = component.render(renderWidth).join("\n");
						const withoutStyles = output.replace(/\x1b\[[0-9;:]*m/g, "");
						assert(!/[\x00-\x08\x0b-\x1f\x7f-\x9f]/.test(withoutStyles), `${name}: active terminal control escaped into result display`);
						assert(output.includes("\x1b[38;2;12;34;56m"), `${name}: result color was lost`);
						assert(withoutStyles.includes("colored ordinary 中文"), `${name}: ordinary result text changed`);
						assert(!withoutStyles.includes("hidden-"), `${name}: terminal string payload leaked`);
					}
				}
			}
			assert(JSON.stringify(result) === original, `${name}: rendering mutated original result`);
		}
	}
	const nativeCode = createCodemodeToolDefinition();
	const codeDefinition = { ...nativeCode, ...fakePi.resolveRenderers("codemode", nativeCode) };
	const codeResult = {
		content: [{ type: "text", text }],
		details: { calls: [{ id: "safe", name: `read${controls.join("")}`, args: `${"x".repeat(65)}${text}`, status: "error", error: text }] },
		isError: true,
	};
	const code = toolComponent("codemode", { code: `${"x".repeat(65)}${text}` }, codeResult, codeDefinition as never);
	for (const partial of [true, false]) {
		code.updateResult(codeResult as never, partial);
		for (const expanded of [false, true]) {
			code.setExpanded(expanded);
			for (const renderWidth of [12, 60, 120]) {
				const output = code.render(renderWidth).join("\n");
				const withoutStyles = output.replace(/\x1b\[[0-9;:]*m/g, "");
				assert(!/[\x00-\x08\x0b-\x1f\x7f-\x9f]/.test(withoutStyles), "codemode leaked terminal controls");
				assert(!withoutStyles.includes("hidden-"), "codemode leaked terminal string payloads");
			}
		}
	}
	// Generic progress clipping must not split a safe SGR sequence into an
	// unfinished escape (the old character-count clipping cut inside this one).
	const generic = toolComponent("mcp__demo__safe", {}, { content: [] }, cases.find(([name]) => name === "mcp__demo__safe")![2]);
	generic.updateResult({ content: [{ type: "text", text: `${"x".repeat(115)}\x1b[38;2;12;34;56mcolored suffix\x1b[0m` }] } as never, true);
	const progress = generic.render(200).join("\n");
	assert(progress.includes("\x1b[38;2;12;34;56m"), "generic progress clipping split a result style");
	assert(!/[\x1b\x7f-\x9f]/.test(plain([progress])), "generic progress clipping introduced an active escape");

	for (const suffix of ["\x1b", "\x1b[", "\x1b[38;2;", "\x1b]52;c;hidden-payload", "\x1bP hidden-payload"]) {
		const component = toolComponent("read", { path: "test.txt" }, {
			content: [{ type: "text", text: `ordinary${suffix}` }],
		});
		for (const expanded of [false, true]) {
			component.setExpanded(expanded);
			const output = plain(component.render(width));
			assert(output.includes("ordinary"), "unfinished control removed ordinary text");
			assert(!/[\x1b\x7f-\x9f]/.test(output), "unfinished terminal control escaped");
			assert(!output.includes("hidden-payload"), "unfinished string control payload leaked");
		}
	}
	for (const name of ["write", "edit"]) {
		const result = { content: [{ type: "text", text }], details: { diff: `+colored${controls.join("")}` } };
		const original = JSON.stringify(result);
		const component = toolComponent(name, { path: "test.txt" }, result);
		for (const expanded of [false, true]) {
			component.setExpanded(expanded);
			const output = plain(component.render(width));
			assert(output.includes("+1"), `${name}: summary count missing`);
			assert(!output.includes("+colored"), `${name}: diff body should not render`);
			assert(!/[\x00-\x08\x0b-\x1f\x7f-\x9f]/.test(output), `${name}: active control leaked`);
		}
		assert(JSON.stringify(result) === original, `${name}: rendering mutated diff details`);
	}
	console.log("OK  result display: terminal controls removed, colors/text and original results preserved");
}

// Errors stay visible but are reduced to the first line when collapsed.
{
	const component = toolComponent("bash", { command: "false" }, {
		isError: true,
		content: [{ type: "text", text: "command failed\nverbose diagnostic body" }],
	});
	const collapsed = plain(component.render(width));
	assert(collapsed.includes("● Bash $ false"), "error call style changed");
	assert(collapsed.includes("│ command failed"), "collapsed error was hidden");
	assert(!collapsed.includes("verbose diagnostic body"), "collapsed error was not reduced");
	console.log("OK  error renderer: first-line error remains visible");
}

// Unknown tools use the one small generic fallback instead of their full
// result. This covers MCP/custom tools without wrapping their execute method.
{
	const custom: ToolDefinition = {
		name: "mcp__demo__search",
		label: "search",
		description: "test",
		parameters: {},
	};
	const component = new ToolExecutionComponent(
		"mcp__demo__search",
		"test-mcp-preview",
		{ query: "needle" },
		{ showImages: false },
		custom as never,
		fakeUi as never,
		cwd,
	);
	component.markExecutionStarted();
	component.setArgsComplete();
	component.updateResult({ content: [{ type: "text", text: "Searching remote source...\nignored detail" }] } as never, true);
	const partial = plain(component.render(width));
	component.updateResult({
		content: [{ type: "text", text: "custom result\nsecond line\nthird line\nfourth line\nfifth line\nsixth line" }],
	} as never, false);
	const collapsed = plain(component.render(width));
	assert(partial.includes("│ Searching remote source..."), "generic custom partial progress was hidden");
	assert(!partial.includes("ignored detail"), "generic custom partial progress exceeded one line");
	assert(collapsed.includes("● MCP needle"), "generic custom call renderer was not installed");
	assert(collapsed.includes("│ custom result"), "generic custom result did not show first-line summary");
	assert(collapsed.includes("… +3 lines (ctrl+o to expand)"), "generic custom result missing truncation hint");
	assert(!collapsed.includes("fourth line"), "generic custom result exceeded 3-line preview");
	console.log("OK  generic renderer: MCP/custom tools show 3-line result preview");
}

// Registered custom renderers take precedence over the generic fallback.
// Self-rendered MCP output keeps its dedicated UI without extension-added padding.
{
	let callRendered = false;
	let resultRendered = false;
	const custom: ToolDefinition = {
		name: "mcp",
		label: "MCP",
		description: "test",
		parameters: {},
		renderShell: "self",
		renderCall() {
			callRendered = true;
			return new Text("Native MCP call", 0, 0);
		},
		renderResult() {
			resultRendered = true;
			return new Text("Native MCP result", 0, 0);
		},
	};
	const component = toolComponent("mcp", { action: "status" }, {
		content: [{ type: "text", text: "generic result must not render" }],
	}, custom);
	const rendered = plain(component.render(width));

	assert((component as unknown as { getRenderShell(): string }).getRenderShell() === "self", "MCP shell was overridden");
	assert(callRendered && resultRendered, "MCP native renderers were not used");
	assert(rendered.includes("Native MCP call"), `MCP native call missing: ${rendered}`);
	assert(rendered.includes("Native MCP result"), `MCP native result missing: ${rendered}`);
	assert(!rendered.includes("generic result must not render"), "MCP result fell back to generic output");
	const visible = ensureArray(component.render(width)).map(stripAnsi).filter((line) => line.trim().length > 0);
	assert(
		visible.every((line) => line === line.trimStart()),
		`MCP output received extension-added padding: ${JSON.stringify(visible)}`,
	);
	console.log("OK  MCP renderer: native call/result keep full width");
}

// If a custom tool only supplies one renderer, preserve it and fill the
// missing half with the compact generic renderer in a transparent shell.
{
	const transparentCwd = mkdtempSync(join(tmpdir(), "pi-cc-tools-partial-renderer-"));
	mkdirSync(join(transparentCwd, ".pi"));
	writeFileSync(join(transparentCwd, ".pi", "settings.json"), JSON.stringify({ toolBackground: "transparent" }));
	const callOnly: ToolDefinition = {
		name: "call_only",
		label: "call only",
		description: "test",
		parameters: {},
		renderCall() {
			return new Text("Native call only", 0, 0);
		},
	};
	const callComponent = toolComponent("call_only", { query: "needle" }, {
		content: [{ type: "text", text: "generic result" }],
	}, callOnly, transparentCwd);
	const callRendered = plain(callComponent.render(width));
	assert((callComponent as unknown as { getRenderShell(): string }).getRenderShell() === "self", "partial renderer shell was not transparent");
	assert(callRendered.includes("Native call only"), `partial native call missing: ${callRendered}`);
	assert(callRendered.includes("generic result"), `partial generic result missing: ${callRendered}`);

	const resultOnly: ToolDefinition = {
		name: "result_only",
		label: "result only",
		description: "test",
		parameters: {},
		renderResult() {
			return new Text("Native result only", 0, 0);
		},
	};
	const resultComponent = toolComponent("result_only", { query: "needle" }, {
		content: [{ type: "text", text: "ignored generic result" }],
	}, resultOnly, transparentCwd);
	const resultRendered = plain(resultComponent.render(width));
	assert(resultRendered.includes("needle"), `partial generic call missing: ${resultRendered}`);
	assert(resultRendered.includes("Native result only"), `partial native result missing: ${resultRendered}`);
	assert(!resultRendered.includes("ignored generic result"), "partial native result was replaced");
	rmSync(transparentCwd, { recursive: true, force: true });
	console.log("OK  partial renderer: registered half wins and missing half uses fallback");
}

// Re-registering the extension (the /reload path) must reuse the installed
// prototype wrappers instead of stacking another generic-renderer layer.
{
	const prototype = ToolExecutionComponent.prototype as unknown as Record<string, unknown>;
	const methods = [prototype.getRenderShell, prototype.getCallRenderer, prototype.getResultRenderer];
	extension.default(new FakePi() as never);
	assert(prototype.getRenderShell === methods[0], "reload replaced the shell wrapper");
	assert(prototype.getCallRenderer === methods[1], "reload replaced the call wrapper");
	assert(prototype.getResultRenderer === methods[2], "reload replaced the result wrapper");
	console.log("OK  renderer reload: prototype wrappers remain single-layered");
}

// In transparent modes, Agent/subagent tools keep their registered renderer
// and native background while every other default-shell tool becomes unboxed.
{
	const transparentCwd = mkdtempSync(join(tmpdir(), "pi-cc-tools-background-"));
	mkdirSync(join(transparentCwd, ".pi"));
	writeFileSync(join(transparentCwd, ".pi", "settings.json"), JSON.stringify({ toolBackground: "transparent" }));
	try {
		for (const name of ["Agent", "subagent"]) {
			let callRendered = false;
			let resultRendered = false;
			const agentDefinition: ToolDefinition = {
				name: name,
				label: name,
				description: "test",
				parameters: {},
				renderCall() {
					callRendered = true;
					return new Text(`Native ${name} call`, 0, 0);
				},
				renderResult() {
					resultRendered = true;
					return new Text(`Native ${name} result`, 0, 0);
				},
			};
			const agent = new ToolExecutionComponent(
				name,
				`test-${name}`,
				{ subagent_type: "Explore", description: "scan API", prompt: "Inspect the API" },
				{ showImages: false },
				agentDefinition as never,
				fakeUi as never,
				transparentCwd,
			);
			agent.markExecutionStarted();
			agent.updateResult({ content: [{ type: "text", text: "full agent result" }] } as never, false);
			const agentLines = ensureArray(agent.render(width));
			const rendered = plain(agentLines);

			assert((agent as unknown as { getRenderShell(): string }).getRenderShell() === "default", "Agent shell was overridden");
			assert(agentLines.some((line) => line.includes(theme.getBgAnsi("toolSuccessBg"))), "Agent background was missing");
			assert(callRendered && resultRendered, "Agent native renderers were not used");
			assert(rendered.includes(`Native ${name} call`), `Agent native call missing: ${rendered}`);
			assert(rendered.includes(`Native ${name} result`), `Agent native result missing: ${rendered}`);
			assert(!rendered.includes("full agent result"), "Agent fell back to generic text output");

		}

		const customDefinition: ToolDefinition = {
			name: "custom",
			label: "custom",
			description: "test",
			parameters: {},
			renderCall: () => new Text("Custom call", 0, 0),
			renderResult: () => new Text("Custom result", 0, 0),
		};
		const custom = new ToolExecutionComponent(
			"custom",
			"test-custom-background",
			{},
			{ showImages: false },
			customDefinition as never,
			fakeUi as never,
			transparentCwd,
		);
		custom.markExecutionStarted();
		custom.updateResult({ content: [{ type: "text", text: "result" }] } as never, false);
		const customLines = ensureArray(custom.render(width));
		assert((custom as unknown as { getRenderShell(): string }).getRenderShell() === "self", "non-Agent shell kept its background");
		assert(!customLines.some((line) => line.includes(theme.getBgAnsi("toolSuccessBg"))), "non-Agent background was present");
		console.log("OK  Agent/subagent renderers: native calls, results and backgrounds preserved");
	} finally {
		rmSync(transparentCwd, { recursive: true, force: true });
	}
}

// Ordinary assistant content stays on Pi's native renderer without horizontal padding.
{
	const message = {
		role: "assistant",
		content: [{ type: "text", text: "hello" }],
		stopReason: "stop",
	};
	const component = new AssistantMessageComponent(message as never, false);
	const children = (component as unknown as { contentContainer?: { children?: unknown[] } }).contentContainer?.children ?? [];
	assert(!children.some((child) => (child as { constructor?: { name?: string } }).constructor?.name === "DottedParagraph"), "assistant renderer was globally replaced");
	assert(message.content[0].text === "hello", "assistant message was mutated");
	assertTextStartsAtColumnZero(ensureArray(component.render(width)), "hello");

	const error = new AssistantMessageComponent({
		role: "assistant",
		content: [],
		stopReason: "error",
		errorMessage: "failure",
	} as never, false);
	assertTextStartsAtColumnZero(ensureArray(error.render(width)), "Error: failure");
	console.log("OK  native messages: assistant text and errors use full width");
}

// A quiet new session keeps one row above its first user message.
{
	const chatContainer = new Container();
	const fakeInteractiveMode = {
		chatContainer,
		getUserMessageText(message: { content?: unknown }) {
			return typeof message.content === "string" ? message.content : "";
		},
		getMarkdownThemeWithSettings() {
			return undefined;
		},
		getMarkdownTransformers() {
			return [];
		},
		toolOutputExpanded: false,
		editor: {},
	};
	const addMessageToChat = (InteractiveMode.prototype as unknown as {
		addMessageToChat(message: unknown, options?: unknown): void;
	}).addMessageToChat;
	addMessageToChat.call(fakeInteractiveMode, { role: "user", content: "first message" });
	assert(chatContainer.children.length === 2, "first user message did not receive one leading spacer");
	assert(chatContainer.children[0]?.constructor.name === "Spacer", "first user message spacer was not first");

	addMessageToChat.call(fakeInteractiveMode, { role: "user", content: "second message" });
	assert(chatContainer.children.length === 4, "subsequent user message spacing changed");
	console.log("OK  first message: one top spacer without changing later spacing");
}

// Keep Pi's native one-line gap between transcript output and the editor.
{
	const renderWidgetContainer = (InteractiveMode.prototype as unknown as {
		renderWidgetContainer(
			container: Container,
			widgets: Map<string, Component>,
			spacerWhenEmpty: boolean,
			leadingSpacer: boolean,
		): void;
	}).renderWidgetContainer;
	const container = new Container();
	renderWidgetContainer.call({}, container, new Map(), true, true);
	assert(container.children.length === 1, "empty widget container lost the native spacer");
	assert(container.children[0]?.constructor.name === "Spacer", "empty widget gap was not a spacer");

	renderWidgetContainer.call(
		{},
		container,
		new Map([["todos", new Text("Todos", 0, 0) as Component]]),
		true,
		true,
	);
	assert(container.children.length === 2, "non-empty widget spacing changed");
	console.log("OK  idle layout: native one-line editor gap is preserved");
}

// Decorate the active editor without replacing its input handling or framing autocomplete items.
{
	let requests = 0;
	const tui = { requestRender() { requests++; }, terminal: { rows: 20 } };
	const existing = new CustomEditor(tui as never, getEditorTheme(), testKeybindings as never, { embedWorkingStatus: true });
	let activeFactory: (...args: unknown[]) => CustomEditor = () => existing;
	let editor: CustomEditor | undefined;
	const ui = {
		theme, setWorkingIndicator() {}, setWorkingMessage() {}, setWorkingVisible() {},
		getEditorComponent: () => activeFactory,
		setEditorComponent(factory: typeof activeFactory) {
			activeFactory = factory;
			editor = factory(tui, getEditorTheme(), testKeybindings);
		},
	};
	const start = async () => {
		for (const handler of fakePi.events.get("session_start") ?? []) await handler({}, { mode: "tui", hasUI: true, cwd, ui });
	};
	await start();
	assert(editor === existing, "prompt frame replaced the existing editor");
	editor.focused = true;
	editor.setPaddingX(0);
	const empty = editor.render(20);
	assert(empty[1].includes(` > ${CURSOR_MARKER}`), "prompt displaced the native IME marker");
	assert(empty.map(stripTerminalSequences).join("\n") === "╭──────────────────╮\n│ >                │\n╰──────────────────╯", "unexpected prompt frame");

	const installed = activeFactory;
	const framedRender = editor.render;
	await start();
	assert(activeFactory === installed, "session restart wrapped the same factory twice");
	activeFactory = () => existing;
	await start();
	assert(editor.render === framedRender, "another factory returning the same editor caused double framing");

	// Pi updates borderColor without changing the draft when the thinking level changes.
	for (const level of ["off", "low", "high", "xhigh"] as const) {
		const color = theme.getThinkingBorderColor(level);
		editor.borderColor = color;
		const [top, input, bottom] = editor.render(20);
		assert(top === color("╭──────────────────╮") && bottom === color("╰──────────────────╯"), `wrong ${level} border`);
		assert(input.startsWith(color("│")) && input.endsWith(color("│")), `wrong ${level} sides`);
	}
	let changes = 0;
	editor.onChange = (text) => {
		changes++;
		existing.borderColor = text.trimStart().startsWith("!") ? theme.getBashModeBorderColor() : theme.getThinkingBorderColor("high");
	};
	editor.setText("  !echo hello");
	assert(editor.render(48)[1].startsWith(theme.fg("bashMode", "│")), "restored bash draft lost its border color");
	editor.setText("long draft\n".repeat(1000));
	assert(editor.render(48)[1].startsWith(theme.fg("thinkingHigh", "│")), "normal draft lost its thinking color");
	assert(changes === 2, "prompt frame dropped or duplicated onChange");
	const getText = editor.getText.bind(editor);
	let reads = 0;
	editor.getText = () => { reads++; return getText(); };
	requests = 0;
	for (let i = 0; i < 100; i++) {
		editor.setPaddingX(0);
		editor.render(48);
	}
	assert(requests === 0 && reads === 0, `stable prompt requested ${requests} renders and ${reads} full reads`);
	editor.getText = getText;
	console.log("OK  prompt performance: no duplicate framing, stable refresh requests or full draft reads");

	editor.setText("你好世界🌍\n下一行");
	for (const columns of [20, 9, 3, 14]) {
		const rows = editor.render(columns);
		assert(rows.every((row) => visibleWidth(row) <= columns), `editor overflow at ${columns} columns`);
	}
	const wrapped = editor.render(14).map(stripTerminalSequences);
	assert(wrapped[1].startsWith("│ > 你好世") && wrapped[2].startsWith("│   界🌍"), "wrapped prompt misaligned");
	editor.handleMouse({ type: "click", button: "left", x: 6, y: 1, width: 14 } as never);
	assert(editor.getCursor().col === 1, "mouse coordinates ignored the prompt inset");

	editor.setWorkingStatusIndicator({ renderInBorder: () => "Working…" } as never);
	editor.setText("line\n".repeat(12));
	const workingColor = theme.getThinkingBorderColor("low");
	editor.borderColor = workingColor;
	const working = editor.render(48);
	assert(working[0].startsWith(workingColor("╭")) && working[0].endsWith(workingColor("╮")), "working corners lost color");
	assert(working.slice(1, -1).every((row) => row.startsWith(workingColor("│")) && row.endsWith(workingColor("│"))), "working sides lost color");
	assert(working.at(-1) === workingColor("╰" + "─".repeat(46) + "╯"), "working bottom lost color");
	const top = stripTerminalSequences(working[0]);
	assert(top.includes("Working…") && top.includes("↑ 7 more"), "frame hid the working or scroll indicator");
	editor.setText("");
	editor.setAutocompleteProvider({
		getSuggestions: async () => ({ items: [{ value: "reload", label: "reload" }], prefix: "/" }),
		applyCompletion: () => { throw new Error("unexpected completion"); },
	});
	editor.handleInput("/");
	await new Promise((resolve) => setImmediate(resolve));
	const menu = editor.render(48).map(stripTerminalSequences);
	assert(menu[2].startsWith("╰") && menu[3]?.includes("reload") && !menu[3].includes("│"), "autocomplete was framed as input");
	console.log("OK  prompt frame: native editor, IME, wrapping, mouse, status and autocomplete preserved");
}

// Pi's native working indicator remains visible while the agent is streaming.
{
	const workingIndicators: Array<{ frames?: string[] } | undefined> = [];
	const workingMessages: Array<string | undefined> = [];
	const visibility: boolean[] = [];
	const thinkingLabels: Array<string | undefined> = [];
	let autocompleteRegistered = 0;
	const ui = {
		theme,
		addAutocompleteProvider() {
			autocompleteRegistered++;
		},
		setWorkingIndicator(value?: { frames?: string[] }) { workingIndicators.push(value); },
		setWorkingMessage(value?: string) { workingMessages.push(value); },
		setWorkingVisible(value: boolean) { visibility.push(value); },
		setHiddenThinkingLabel(value?: string) { thinkingLabels.push(value); },
	};
	const context = { hasUI: true, cwd, ui };
	for (const name of ["session_start", "before_agent_start", "agent_start", "turn_start"]) {
		for (const handler of fakePi.events.get(name) ?? []) await handler({ type: name }, context);
	}

	// `$skill` handling is intentionally omitted (delegated to dedicated extensions such as pi-skill-dollar).
	assert(autocompleteRegistered === 0, "extension unexpectedly registered a $skill autocomplete provider");
	assert(!(Symbol.for("pi-cc-tools:skill-autocomplete") in Editor.prototype), "extension unexpectedly patched Editor.prototype");
	const sections: Record<string, string> = { referenced_skills: "KEEP_ME" };
	for (const event of [
		{ type: "before_agent_start", messageType: "user", prompt: "Use $demo", systemPromptOptions: { sections } },
		{ type: "before_agent_start", messageType: "custom", message: { role: "custom", content: "hi" }, systemPromptOptions: { sections } },
	]) {
		for (const handler of fakePi.events.get("before_agent_start") ?? []) await handler(event, context);
		assert(sections.referenced_skills === "KEEP_ME", `before_agent_start modified referenced_skills on ${event.messageType} turn`);
	}
	console.log("OK  no $skill overlap: Editor untouched and referenced_skills preserved across user/custom turns");

	assert(workingIndicators.length > 0 && workingIndicators.at(-1) === undefined, "default working indicator was not restored");
	assert(workingMessages.length > 0 && workingMessages.at(-1) === undefined, "default working message was not restored");
	assert(visibility.at(-1) === true, "working indicator row was not enabled");
	assert(thinkingLabels.length === 0 || thinkingLabels.at(-1) !== "", "thinking label was cleared — should be left for native pi handling");
	for (const handler of fakePi.events.get("agent_end") ?? []) {
		await handler({ type: "agent_end" }, context);
	}
	assert(visibility.at(-1) === false, "working indicator row remained after agent_end");
	for (const handler of fakePi.events.get("before_agent_start") ?? []) {
		await handler({ type: "before_agent_start" }, context);
	}
	assert(visibility.at(-1) === true, "working indicator row was not restored for the next run");
	console.log("OK  working indicator: visible while active, removed after completion");
}

// ── Alignment: every tool type uses the same left padding ──
{
	const testCases: { name: string; args: Record<string, unknown> }[] = [
		{ name: "read", args: { path: "src/index.ts" } },
		{ name: "bash", args: { command: "ls -la" } },
		{ name: "write", args: { path: "src/out.ts", content: "x" } },
		{ name: "edit", args: { path: "src/out.ts", edits: [{ oldText: "a", newText: "b" }] } },
		{ name: "grep", args: { pattern: "foo", path: "." } },
		{ name: "find", args: { pattern: "*.ts", path: "." } },
		{ name: "ls", args: { path: "." } },
	];

	function callIndent(line: string): number {
		const stripped = stripAnsi(line);
		const match = stripped.match(/^(\s*)/);
		return match ? match[1].length : 0;
	}

	function branchIndent(line: string): number | undefined {
		const stripped = stripAnsi(line);
		const idx = stripped.indexOf("│");
		return idx >= 0 ? idx : undefined;
	}

	const callIndents = new Map<string, number>();

	for (const { name, args } of testCases) {
		const component = toolComponent(name, args, {
			content: [{ type: "text", text: "ok\nline2" }],
		});
		const lines = ensureArray(component.render(width)).filter((line) => stripAnsi(line).trim().length > 0);

		// Every tool must show a call line with the status dot
		const callLine = lines[0];
		assert(stripAnsi(callLine).includes("●"), `${name} call line was not the first visible line`);
		const renderedCallIndent = callIndent(callLine);
		callIndents.set(name, renderedCallIndent);

		// Every tool result (collapsed) must have a branch block
		const branchLine = lines.find((line) => stripAnsi(line).includes("│"));
		const renderedResultIndent = branchLine ? branchIndent(branchLine) : undefined;

		// Error variant: must align with success variant
		const errComponent = toolComponent(name, args, {
			isError: true,
			content: [{ type: "text", text: "fail" }],
		});
		const errCallLine = ensureArray(errComponent.render(width)).find((line) => stripAnsi(line).trim().length > 0);
		assert(errCallLine, `${name} error call line was missing`);
		const errorCallIndent = callIndent(errCallLine);

		assert(renderedCallIndent === 0, `${name} call indent was ${renderedCallIndent}, expected 0`);
		assert(renderedResultIndent === 0, `${name} result indent was ${renderedResultIndent}, expected 0`);
		assert(errorCallIndent === 0, `${name} error call indent was ${errorCallIndent}, expected 0`);
		console.log(`  ${name.padEnd(6)} call@${renderedCallIndent} branch@${renderedResultIndent ?? "?"} errCall@${errorCallIndent}`);
	}

	// All call lines must have the same indentation
	const indentValues = [...new Set(callIndents.values())];
	assert(indentValues.length === 1, `call line indent varies across tools: ${JSON.stringify([...callIndents])}`);

	console.log(`OK  alignment: all ${testCases.length} tools share call indent=${indentValues[0]}`);
}

// ── Pending (partial) status dots align with completed dots ──
{
	// Pending read
	const definition = resolvedBuiltIn("read");
	assert(definition, "missing read definition");
	const pending = new ToolExecutionComponent("read", "test-pending-align", { path: "f" }, { showImages: false }, definition as never, fakeUi as never, cwd);
	pending.markExecutionStarted();
	const pendingLine = ensureArray(pending.render(width)).map(stripAnsi).find((line) => line.trim().length > 0) ?? "";

	// Completed read
	const completed = toolComponent("read", { path: "f" }, { content: [{ type: "text", text: "ok" }] });
	const completedLine = ensureArray(completed.render(width)).map(stripAnsi).find((line) => line.trim().length > 0) ?? "";

	// Both should have same leading whitespace before content
	const pendingIndent = pendingLine.match(/^(\s*)/)?.[1].length ?? 0;
	const completedIndent = completedLine.match(/^(\s*)/)?.[1].length ?? 0;
	assert(pendingIndent === completedIndent, `pending indent ${pendingIndent} != completed indent ${completedIndent}`);
	assert(pendingIndent === 0, `pending indent was ${pendingIndent}, expected 0`);
	console.log("OK  alignment: pending ○ and completed ● use full width");
}

// ── Custom/todo tools use the same unboxed, left-aligned shell ──
{
	const todoDefinition: ToolDefinition = {
		name: "todo",
		label: "todo",
		description: "test",
		parameters: {},
		renderCall: (_args: unknown, renderTheme: typeof theme) => new Text(
			renderTheme.fg("toolTitle", "todo create sample"),
			0,
			0,
		),
		renderResult: (_result: unknown, _options: unknown, renderTheme: typeof theme) => new Text(
			renderTheme.fg("success", "✓ pending"),
			0,
			0,
		),
	};
	const component = toolComponent("todo", { action: "create", subject: "sample" }, {
		content: [{ type: "text", text: "created" }],
	}, todoDefinition);
	const visible = ensureArray(component.render(width)).map(stripAnsi).filter((line) => line.trim().length > 0);
	assert(visible.some((line) => line.includes("todo create sample")), "todo kept the default colored shell");
	assert(visible.every((line) => line === line.trimStart()), `todo output received extension-added padding: ${JSON.stringify(visible)}`);
	console.log("OK  alignment: todo/custom shell is unboxed and uses full width");
}

// ── Todo and subagent widgets receive the full terminal width ──
{
	const extensionWidgetsAbove = new Map<string, Component>();
	const extensionWidgetsBelow = new Map<string, Component>();
	const fakeInteractiveMode = {
		extensionWidgetsAbove,
		extensionWidgetsBelow,
		ui: {},
		renderWidgets() {},
	};
	const setExtensionWidget = (InteractiveMode.prototype as unknown as {
		setExtensionWidget(
			key: string,
			content: (...args: unknown[]) => Component,
			options?: unknown,
		): void;
	}).setExtensionWidget;
	const cases = [
		{ key: "rpiv-todos", placement: "aboveEditor", text: "● Todos (0/1)\n└─ ○ Queued" },
		{ key: "agents", placement: "aboveEditor", text: "● Explore scanning API" },
		{ key: "fleet", placement: "belowEditor", text: "○ main\n○ Explore" },
	] as const;

	for (const testCase of cases) {
		setExtensionWidget.call(
			fakeInteractiveMode,
			testCase.key,
			() => new Text(testCase.text, 0, 0),
			{ placement: testCase.placement },
		);
		const widgets = testCase.placement === "belowEditor" ? extensionWidgetsBelow : extensionWidgetsAbove;
		const widget = widgets.get(testCase.key);
		assert(widget, `${testCase.key} widget was not registered`);
		const visible = widget.render(width).map(stripAnsi).filter((line) => line.trim().length > 0);
		assert(
			visible.every((line) => line === line.trimStart()),
			`${testCase.key} widget received extension-added padding: ${JSON.stringify(visible)}`,
		);
	}

	const terminalWidth = 95;
	let receivedWidth: number | undefined;
	setExtensionWidget.call(
		fakeInteractiveMode,
		"agents",
		() => ({
			render: (renderWidth: number) => {
				receivedWidth = renderWidth;
				return [theme.fg("muted", "x".repeat(renderWidth))];
			},
			invalidate() {},
		}),
		{ placement: "aboveEditor" },
	);
	const agentWidget = extensionWidgetsAbove.get("agents");
	assert(agentWidget, "agents width regression widget was not registered");
	const agentLines = agentWidget.render(terminalWidth);
	assert(receivedWidth === terminalWidth, `agent widget received width ${receivedWidth}, expected ${terminalWidth}`);
	assert(
		agentLines.every((line) => visibleWidth(line) === terminalWidth),
		`agent widget did not use the full terminal width: ${agentLines.map(visibleWidth).join(", ")}`,
	);
	console.log("OK  alignment: todo and subagent widgets use full terminal width");
}

// ── Write/edit render single-line `Edit path (+N -N)` without `x edits` or diff body ──
{
	const tempDirectory = mkdtempSync(join(tmpdir(), "pi-cc-tools-test-"));
	const previousHome = process.env.HOME;
	try {
		const path = "@sample　file.txt";
		writeFileSync(join(tempDirectory, path), "alpha\nold\nomega\n");

		const writeDefinition = resolvedBuiltIn("write", tempDirectory);
		const writeArgs = { path, content: "alpha\nnew\nomega\n" };
		const writeResult = await executeBuiltInWithHooks("write", "test-write-summary", writeArgs, { cwd: tempDirectory });
		assert(!("diff" in ((writeResult.details as Record<string, unknown>) ?? {})), "write should not persist diff text in details");
		const writeComponent = toolComponent("write", writeArgs, writeResult, writeDefinition, tempDirectory);
		for (const expanded of [false, true]) {
			writeComponent.setExpanded(expanded);
			const visible = ensureArray(writeComponent.render(width)).filter((line) => stripAnsi(line).trim().length > 0);
			const writeOutput = plain(visible);
			assert(visible.length === 1, `write should render on one line: ${writeOutput}`);
			assert(writeOutput === `● Write ${path} (+1 -1)`, `unexpected write single-line format: ${writeOutput}`);
		}
		const restoredWriteResult = JSON.parse(JSON.stringify(writeResult)) as Record<string, unknown>;
		const restoredWriteOutput = plain(ensureArray(toolComponent("write", writeArgs, restoredWriteResult, writeDefinition, tempDirectory).render(width)));
		assert(restoredWriteOutput.includes(`Write ${path} (+1 -1)`), `serialized write summary was lost: ${restoredWriteOutput}`);

		// New file and unchanged writes use single-line fast paths.
		const newWriteResult = await executeBuiltInWithHooks("write", "test-write-new", { path: "brand-new.txt", content: "one\ntwo\nthree\n" }, { cwd: tempDirectory });
		const newWriteOutput = plain(ensureArray(toolComponent("write", { path: "brand-new.txt" }, newWriteResult, writeDefinition, tempDirectory).render(width)));
		assert(newWriteOutput.includes("● Write brand-new.txt (new file +3)"), `new file write summary was wrong: ${newWriteOutput}`);

		const unchangedWriteResult = await executeBuiltInWithHooks("write", "test-write-same", { path: "brand-new.txt", content: "one\ntwo\nthree\n" }, { cwd: tempDirectory });
		const unchangedWriteOutput = plain(ensureArray(toolComponent("write", { path: "brand-new.txt" }, unchangedWriteResult, writeDefinition, tempDirectory).render(width)));
		assert(unchangedWriteOutput.includes("● Write brand-new.txt (unchanged)"), `unchanged write summary was wrong: ${unchangedWriteOutput}`);

		// Home (~/) paths resolve identically to Pi's native write tool.
		process.env.HOME = tempDirectory;
		writeFileSync(join(tempDirectory, "home-existing.txt"), "before\n");
		const homeWriteResult = await executeBuiltInWithHooks("write", "test-write-home", { path: "~/home-existing.txt", content: "after\n" }, { cwd: cwd });
		const homeWriteOutput = plain(ensureArray(toolComponent("write", { path: "~/home-existing.txt" }, homeWriteResult, writeDefinition, cwd).render(width)));
		assert(homeWriteOutput.includes("● Write ~/home-existing.txt (+1 -1)"), `write misidentified ~/ existing file: ${homeWriteOutput}`);

		// Nested codemode write calls (parentToolCallId set) skip diff computation.
		const nestedWriteResult = await executeBuiltInWithHooks(
			"write",
			"parent/1",
			{ path: "nested.txt", content: "hello\n" },
			{ cwd: tempDirectory },
			{ parentToolCallId: "parent" },
		);
		assert(nestedWriteResult.details === undefined, "nested write unnecessarily attached diff details");

		// Multi-edit call omits `(N edits)` and renders one line: `● Edit <path> (+N -N)`.
		const editDefinition = resolvedBuiltIn("edit", tempDirectory);
		const editArgs = {
			path,
			edits: [
				{ oldText: "alpha", newText: "alpha1\nalpha2" },
				{ oldText: "new", newText: "newer\nextra" },
			],
		};
		const editResult = await executeBuiltInWithHooks("edit", "test-edit-summary", editArgs, { cwd: tempDirectory });
		const editComponent = toolComponent("edit", editArgs, editResult, editDefinition, tempDirectory);
		for (const expanded of [false, true]) {
			editComponent.setExpanded(expanded);
			const visible = ensureArray(editComponent.render(width)).filter((line) => stripAnsi(line).trim().length > 0);
			const editOutput = plain(visible);
			assert(visible.length === 1, `edit should render on one line: ${editOutput}`);
			assert(editOutput === `● Edit ${path} (+4 -2)`, `unexpected edit single-line format: ${editOutput}`);
			assert(!editOutput.includes("edits"), `edit should not show (N edits): ${editOutput}`);
		}

		// Long file paths stay on one line, preserve filename and (+N -N) across terminal widths.
		const longPath = "packages/very-long-workspace/src/modes/interactive/components/tool-execution.ts";
		const longEdit = toolComponent("edit", { path: longPath }, {
			content: [{ type: "text", text: "ok" }],
			details: { piCcTools: { diffSummary: { added: 60, removed: 117, newFile: false } } },
		}, editDefinition, tempDirectory);
		for (const renderWidth of [120, 60, 44, 30, 20, 12, 1]) {
			const rendered = ensureArray(longEdit.render(renderWidth));
			const visible = rendered.filter((line) => stripAnsi(line).trim().length > 0);
			assert(visible.length === 1, `long edit wrapped to ${visible.length} lines at width ${renderWidth}`);
			assert(rendered.every((line) => visibleWidth(line) <= renderWidth), `long edit overflowed width ${renderWidth}`);
			const text = plain(visible);
			if (renderWidth >= 44) {
				assert(text.includes("tool-execution.ts") && text.includes("(+60 -117)"), `long edit dropped filename or summary at width ${renderWidth}: ${text}`);
			} else if (renderWidth >= 24) {
				assert(text.includes("(+60 -117)"), `long edit dropped (+60 -117) at width ${renderWidth}: ${text}`);
			}
		}

		// CJK long paths truncate on grapheme boundaries without exceeding width.
		const cjkPath = "工作空间/子目录结构/非常长的中文配置文件名称说明.json";
		const cjkEdit = toolComponent("edit", { path: cjkPath }, {
			content: [{ type: "text", text: "ok" }],
			details: { piCcTools: { diffSummary: { added: 8, removed: 3, newFile: false } } },
		}, editDefinition, tempDirectory);
		for (const renderWidth of [40, 24, 16]) {
			const rendered = ensureArray(cjkEdit.render(renderWidth));
			assert(rendered.every((line) => visibleWidth(line) <= renderWidth), `CJK edit overflowed width ${renderWidth}`);
			if (renderWidth >= 24) assert(plain(rendered).includes("(+8 -3)"), `CJK edit dropped (+8 -3) at width ${renderWidth}`);
		}

		// Resumed edit history without details.piCcTools computes +N -N inline from native details.diff.
		const legacyEditOutput = plain(ensureArray(toolComponent("edit", editArgs, {
			content: [{ type: "text", text: "ok" }],
			details: { diff: "-2 old\n+2 new\n+3 extra" },
		}, editDefinition, tempDirectory).render(width)));
		assert(legacyEditOutput.includes(`● Edit ${path} (+2 -1)`) && !legacyEditOutput.includes("+3 extra"), `legacy edit summary was wrong: ${legacyEditOutput}`);

		// Large files (> 512KB) skip pre-read cleanly without blocking or bloating details.
		const largePath = "large-file.txt";
		writeFileSync(join(tempDirectory, largePath), "a".repeat(600_000));
		const largeWriteResult = await executeBuiltInWithHooks("write", "test-write-large", { path: largePath, content: "b".repeat(600_000) }, { cwd: tempDirectory });
		assert(largeWriteResult.details === undefined, "oversized write unexpectedly persisted diff details");

		console.log("OK  write/edit single-line: `Edit path (+N -N)`, long/CJK path clipping, no `x edits`");
	} finally {
		if (previousHome === undefined) delete process.env.HOME;
		else process.env.HOME = previousHome;
		rmSync(tempDirectory, { recursive: true, force: true });
	}
}

// ── Thinking shows static `Thinking...` when collapsed; click / Ctrl+O still expands ──
{
	const thinkingTextAnsi = theme.getColorMode() === "truecolor"
		? "\x1b[38;2;165;173;203m"
		: "\x1b[38;5;146m";
	const historicalMessage = {
		role: "assistant",
		content: [{ type: "thinking", thinking: "historical thought" }],
		stopReason: "stop",
		timestamp: 1,
		_piCcToolsThinkDurationMs: 1_234,
	};
	const historical = new AssistantMessageComponent(historicalMessage as never, true);
	const historicalRender = ensureArray(historical.render(width));
	const historicalOutput = plain(historicalRender);
	assert(historicalOutput.includes("Thinking..."), "historical static Thinking... label was missing");
	assert(!historicalOutput.includes("historical thought"), "collapsed thinking leaked thought text");
	assert(!historicalOutput.includes("took "), "historical duration remained visible");
	assert(historicalRender.join("\n").includes(thinkingTextAnsi), "collapsed thinking did not use Macchiato Subtext 0");
	assertTextStartsAtColumnZero(historicalRender, "Thinking...");

	const currentMessage = {
		role: "assistant",
		stopReason: "stop",
		timestamp: 2,
		provider: "test",
		model: "test",
		content: [{
			type: "thinking",
			thinking: Array.from({ length: 12 }, (_, index) => `thought-line-${String(index + 1).padStart(2, "0")}`).join("\n"),
		}],
	};
	const current = new AssistantMessageComponent(currentMessage as never, true);
	current.updateContent(currentMessage as never, true);
	assert((current as unknown as { isStreaming: boolean }).isStreaming, "streaming flag was dropped by wrapper");
	const collapsedLines = ensureArray(current.render(width));
	const collapsedVisible = collapsedLines.map(stripTerminalSequences).filter((line) => line.trim().length > 0);
	assert(collapsedVisible.length === 1 && collapsedVisible[0] === "Thinking...", `collapsed thinking was not a single Thinking... row: ${JSON.stringify(collapsedVisible)}`);
	assert(ensureArray(current.render(1)).every((line) => visibleWidth(line) <= 1), "tiny viewport exceeded width");

	// Mouse click and Ctrl+O still expand and collapse thinking cleanly.
	const thinkingRegion = (current as unknown as { contentContainer: Container }).contentContainer.children.find((child) => "onMouse" in child) as { handleMouse: (event: unknown) => unknown };
	assert(thinkingRegion, "native thinking mouse region was removed");
	thinkingRegion.handleMouse({ type: "click", button: "left" });
	assert(plain(ensureArray(current.render(width))).includes("thought-line-01"), "native click did not reveal full thinking");
	const expandedRegion = (current as unknown as { contentContainer: Container }).contentContainer.children.find((child) => "onMouse" in child) as { handleMouse: (event: unknown) => unknown };
	expandedRegion.handleMouse({ type: "click", button: "left" });
	assert(!plain(ensureArray(current.render(width))).includes("thought-line-01"), "native click did not collapse thinking");

	const expansionHost = {
		toolOutputExpanded: false,
		loadedResourcesContainer: new Container(),
		pendingMessagesContainer: new Container(),
		chatContainer: { children: [current] },
		showStatus() {},
	};
	const setToolsExpanded = (InteractiveMode.prototype as unknown as {
		setToolsExpanded: (expanded: boolean) => void;
	}).setToolsExpanded;
	setToolsExpanded.call(expansionHost, true);
	assert(plain(ensureArray(current.render(width))).includes("thought-line-12"), "Ctrl+O did not expand thinking");
	setToolsExpanded.call(expansionHost, false);
	assert(plain(ensureArray(current.render(width))).includes("Thinking...") && !plain(ensureArray(current.render(width))).includes("thought-line-12"), "Ctrl+O did not collapse back to Thinking...");
	console.log("OK  thinking: static Thinking... label without thought preview, click & Ctrl+O expand preserved");
}


// Expanded thinking must reuse recolored rows on unchanged terminal redraws.
{
	const component = new AssistantMessageComponent({
		role: "assistant", content: [{ type: "thinking", thinking: "cached thought\n".repeat(1000) }],
	} as never, false);
	(component as unknown as { setExpanded(expanded: boolean): void }).setExpanded(true);
	const region = (component as unknown as { contentContainer: Container }).contentContainer.children.find((child) => "onMouse" in child) as unknown as { child: Component };
	assert(region, "expanded thinking region was missing");
	const first = region.child.render(width);
	assert(region.child.render(width) === first, "expanded thinking recolored unchanged rows on every redraw");
	const narrow = region.child.render(20);
	assert(narrow !== first && narrow.every((line) => visibleWidth(line) <= 20), "thinking cache ignored viewport width");
	region.child.invalidate();
	const refreshed = region.child.render(20);
	assert(refreshed !== narrow && plain(refreshed) === plain(narrow), "thinking invalidation did not rebuild the cache");
	console.log("OK  thinking cache: expanded rows reused, width and invalidation rebuild");
}

// Theme switches must update local thinking label/color without changing native theme tokens.
{
	const context = {
		hasUI: true, cwd,
		ui: { get theme() { return theme; }, setWorkingIndicator() {}, setWorkingMessage() {}, setWorkingVisible() {} },
	};
	try {
		for (const handler of fakePi.events.get("before_agent_start") ?? []) await handler({ prompt: "theme check" }, context);
		const message = { role: "assistant", timestamp: 9999, provider: "test", model: "test", content: [{ type: "thinking", thinking: "theme-aware thought" }], stopReason: "stop" };
		const component = new AssistantMessageComponent(message as never, true);
		initTheme("light", false);
		const lightThinking = theme.getFgAnsi("thinkingText");
		component.invalidate();
		const expected = theme.getColorMode() === "truecolor" ? "\x1b[38;2;165;173;203m" : "\x1b[38;5;146m";
		assert(ensureArray(component.render(width)).join("\n").includes(expected), "collapsed thinking lost its local color after switching themes");
		(component as unknown as { setExpanded(expanded: boolean): void }).setExpanded(true);
		assert(ensureArray(component.render(width)).join("\n").includes(expected), "expanded thinking lost its local color after switching themes");
		assert(theme.getFgAnsi("thinkingText") === lightThinking, "thinking modified the light theme");
	} finally {
		initTheme("dark", false);
	}
	console.log("OK  thinking theme: local color follows switches without host mutation");
}
assert(theme.getFgAnsi("thinkingText") === nativeThinkingColor, "extension mutated the host thinking color");

// Stale ExtensionContext after /reload or session replacement must never crash rendering.
{
	let active = true;
	const ui = {
		get theme() { return theme; },
		setWorkingIndicator() {},
		setWorkingMessage() {},
		setWorkingVisible() {},
	};
	const throwingCtx = {
		get hasUI() {
			if (!active) throw new Error("stale ctx");
			return true;
		},
		get ui() {
			if (!active) throw new Error("stale ctx");
			return ui;
		},
		cwd,
	};
	for (const handler of fakePi.events.get("session_start") ?? []) await handler({}, throwingCtx);
	const msg = { role: "assistant", provider: "test", model: "test", timestamp: 54321, content: [{ type: "thinking", thinking: "reload safe" }] };
	const component = new AssistantMessageComponent(msg as never, true);
	assert(plain(ensureArray(component.render(width))).includes("Thinking..."), "initial thinking render failed");
	active = false;
	for (const handler of fakePi.events.get("session_shutdown") ?? []) await handler({}, {});
	component.invalidate();
	assert(plain(ensureArray(component.render(100))).includes("Thinking..."), "collapsed thinking failed after stale ctx invalidation");
	(component as unknown as { setExpanded(expanded: boolean): void }).setExpanded(true);
	assert(plain(ensureArray(component.render(100))).includes("reload safe"), "expanded thinking failed after stale ctx invalidation");
	// Restore live theme getter for subsequent checks.
	for (const handler of fakePi.events.get("session_start") ?? []) await handler({}, { hasUI: true, ui, cwd });
	console.log("OK  reload safety: stale ExtensionContext never crashes thinking renderers");
}

// Default-foreground thinking theme ("\x1b[39m") must not corrupt ANSI resets.
{
	const defaultTheme = new Theme(
		{
			accent: "", border: "", borderAccent: "", borderMuted: "", success: "", error: "", warning: "",
			muted: "", dim: "", text: "", thinkingText: "", userMessageText: "", customMessageText: "",
			customMessageLabel: "", toolTitle: "", toolOutput: "", mdHeading: "", mdLink: "", mdLinkUrl: "",
			mdCode: "", mdCodeBlock: "", mdCodeBlockBorder: "", mdQuote: "", mdQuoteBorder: "", mdHr: "",
			mdListBullet: "", toolDiffAdded: "", toolDiffRemoved: "", toolDiffContext: "", syntaxComment: "",
			syntaxKeyword: "", syntaxFunction: "", syntaxVariable: "", syntaxString: "", syntaxNumber: "",
			syntaxType: "", syntaxOperator: "", syntaxPunctuation: "", thinkingOff: "", thinkingMinimal: "",
			thinkingLow: "", thinkingMedium: "", thinkingHigh: "", thinkingXhigh: "", bashMode: "",
		},
		{
			selectedBg: "", userMessageBg: "", customMessageBg: "", toolPendingBg: "", toolSuccessBg: "", toolErrorBg: "",
		},
		"truecolor",
	);
	const restoreUi = {
		get theme() { return theme; },
		setWorkingIndicator() {},
		setWorkingMessage() {},
		setWorkingVisible() {},
	};
	try {
		for (const handler of fakePi.events.get("session_start") ?? []) {
			await handler({}, { hasUI: true, cwd, ui: { ...restoreUi, get theme() { return defaultTheme; } } });
		}
		const component = new AssistantMessageComponent({
			role: "assistant", content: [{ type: "thinking", thinking: "default fg thought" }],
		} as never, false);
		(component as unknown as { setExpanded(expanded: boolean): void }).setExpanded(true);
		const rendered = ensureArray(component.render(width)).join("\n");
		assert(!rendered.includes("\x1b[38;2;165;173;203m"), "default-fg thinkingText leaked recolor over \\x1b[39m resets");
		assert(plain([rendered]).includes("default fg thought"), "default-fg thinking lost text");
	} finally {
		for (const handler of fakePi.events.get("session_start") ?? []) {
			await handler({}, { hasUI: true, cwd, ui: restoreUi });
		}
	}
	console.log("OK  thinking theme guard: default foreground (\\x1b[39m) does not corrupt resets");
}

// Streaming thinking reuses ThinkingLabel/ThinkingColor instances with zero message_update listeners.
{
	assert(!fakePi.events.has("message_update") && !fakePi.events.has("message_end"), "thinking should not register hot-path message_update/message_end listeners");
	const msg = {
		role: "assistant", provider: "test", model: "test", timestamp: 77777,
		content: [
			{ type: "thinking", thinking: "第0步分析性能。".repeat(3000) + " TAIL_MARKER" },
			{ type: "text", text: "body 1" },
		],
	};
	const component = new AssistantMessageComponent(msg as never, true);
	const firstRegion = (component as unknown as { contentContainer: Container }).contentContainer.children.find((child) => "onMouse" in child) as unknown as { child: Component };
	const firstLabelLines = firstRegion.child.render(width);
	assert(plain(ensureArray(firstLabelLines)) === "Thinking...", "collapsed thinking should show only Thinking...");
	// Updating body text without expanding must reuse the ThinkingLabel instance and cached lines.
	msg.content[1]!.text = "body 2";
	component.updateContent(msg as never, true);
	const secondRegion = (component as unknown as { contentContainer: Container }).contentContainer.children.find((child) => "onMouse" in child) as unknown as { child: Component };
	assert(firstRegion.child === secondRegion.child && secondRegion.child.render(width) === firstLabelLines, "ThinkingLabel instance or cache was not reused");

	// Expanded thinking must also reuse ThinkingColor across streaming text updates.
	(component as unknown as { setExpanded(expanded: boolean): void }).setExpanded(true);
	const expRegion1 = (component as unknown as { contentContainer: Container }).contentContainer.children.find((child) => "onMouse" in child) as unknown as { child: Component };
	const expLines1 = expRegion1.child.render(width);
	msg.content[1]!.text = "body 3";
	component.updateContent(msg as never, true);
	const expRegion2 = (component as unknown as { contentContainer: Container }).contentContainer.children.find((child) => "onMouse" in child) as unknown as { child: Component };
	assert(expRegion1.child === expRegion2.child, "ThinkingColor instance was recreated on unrelated content update");
	assert(expRegion2.child.render(width) === expLines1, "expanded ThinkingColor cache busted on unrelated text delta");
	console.log("OK  thinking streaming: zero message_update listeners and ThinkingLabel/ThinkingColor reuse");
}

// Live shell timer tick reuses preview component without rescanning unchanged stdout.
{
	const bashDef = resolvedBuiltIn("bash")!;
	const state: Record<string, unknown> = {};
	const content = [{ type: "text", text: "line 1\nline 2\nline 3\nline 4\n" }];
	const details = {};
	const context = { cwd, isPartial: true, isError: false, executionStarted: true, showImages: false, state, invalidate() {} };
	bashDef.renderCall!({ command: "sleep 5" }, theme, context as never);
	const first = bashDef.renderResult!({ content, details }, { expanded: false, isPartial: true }, theme, context as never);
	const firstLines = first.render(width);
	// Simulate 1s timer tick with identical content reference
	const second = bashDef.renderResult!(
		{ content, details },
		{ expanded: false, isPartial: true },
		theme,
		{ ...context, lastComponent: first } as never,
	);
	assert(second === first && second.render(width) === firstLines, "1s shell timer tick rebuilt unchanged live tail");
	for (const handler of fakePi.events.get("session_start") ?? []) await handler({}, { hasUI: false, cwd });
	assert(!state.interval, "session_start leaked running shell timer");
	console.log("OK  shell timer: 1s tick reuses live preview cache and cleans up on session_start");
}

// ── Antigravity mirror tools render as compact rows; subagents and Q&A stay native ──
{
	const nativeAgy: ToolRenderers = {
		renderShell: "default",
		renderCall: () => new Text("native agy call", 0, 0),
		renderResult: () => new Text("native agy result", 0, 0),
	};
	const agy = (
		name: string,
		args: Record<string, unknown>,
		result: Record<string, unknown>,
		native: ToolRenderers | null = nativeAgy,
	) => toolComponent(name, args, result, {
		name,
		label: name,
		description: "test",
		parameters: {},
		...fakePi.resolveRenderers(name, native ?? undefined),
	} as ToolDefinition);
	const view = (component: ToolExecutionComponent, expanded = false) => {
		component.setExpanded(expanded);
		return plain(ensureArray(component.render(width)))
			.split("\n").map((line) => line.trimEnd()).filter(Boolean).join("\n");
	};
	const text = (value: string, details?: unknown) => ({ content: [{ type: "text", text: value }], details });
	const header = "Created At: 2026-01-01T00:00:00Z\nCompleted At: 2026-01-01T00:00:01Z\n\n";
	const numbered = Array.from({ length: 8 }, (_, i) => `row-${i + 1}`).join("\n");

	for (const name of ["agy_read", "agy_edit", "agy_write", "agy_bash", "agy_search", "agy_tool"]) {
		assert(!fakePi.tools.has(name), `${name} executor was re-registered`);
		assert(fakePi.resolveRenderers(name, nativeAgy)?.renderShell === "self", `${name} did not use the compact shell`);
		assert(fakePi.resolveRenderers(name, undefined)?.renderCall, `${name} history without the thin client lost its renderer`);
	}
	assert(fakePi.resolveRenderers("agy_subagent", nativeAgy) === nativeAgy, "agy_subagent did not keep its native renderers");

	const read = agy("agy_read", { path: join(cwd, "src/index.ts"), line: 10, limit: 20 }, text(header + numbered));
	const readRows = view(read);
	assert(readRows.startsWith("● Read src/index.ts (offset=10, limit=20)\n│ row-1"), `agy_read row: ${readRows}`);
	assert(!readRows.includes("Created At") && !readRows.includes("row-4") && readRows.includes("+5 lines"), `agy_read preview: ${readRows}`);
	assert(view(read, true).includes("row-8"), "agy_read did not expand");

	const bash = view(agy("agy_bash", { command: "ls -la", title: "ls -la" }, text(header + numbered)));
	assert(bash.startsWith("● Bash $ ls -la\n│ row-1") && !bash.includes("Created At") && !bash.includes("row-4"), `agy_bash: ${bash}`);
	const definition = fakePi.resolveRenderers("agy_bash", nativeAgy)!;
	const shellContext = { cwd, isPartial: false, isError: false, args: { command: "ls" }, state: {}, durationMs: 2500 };
	const timed = definition.renderResult!(text("ok") as never, { expanded: false, isPartial: false } as never, theme, shellContext as never);
	assert(plain(timed.render(width)).includes("took 2.5s"), "agy_bash lost the duration");

	const mcp = view(agy("agy_bash", { title: "Run mcp_agy-fast_fast_batch_search", kind: "other" }, text(header + numbered)));
	assert(mcp.startsWith("● MCP agy-fast_fast_batch_search\n│ row-1") && !mcp.includes("row-4"), `agy_bash without command: ${mcp}`);

	const diffs = [{ path: join(cwd, "src/a.ts"), oldText: "alpha\nold-line\n", newText: "alpha\nnew-line\n" }];
	const edit = agy("agy_edit", { path: join(cwd, "src/a.ts") }, text("Updated src/a.ts", { diffs }));
	assert(view(edit) === "● Edit src/a.ts (+1 -1)", `agy_edit collapsed: ${view(edit)}`);
	const expandedEdit = view(edit, true);
	assert(expandedEdit.includes("old-line") && expandedEdit.includes("new-line"), `agy_edit expanded: ${expandedEdit}`);
	assert(view(edit) === "● Edit src/a.ts (+1 -1)", "agy_edit did not collapse again");

	const write = view(agy("agy_write", { title: "File src/new.ts" }, text("Updated src/new.ts", {
		diffs: [{ path: "src/new.ts", oldText: "", newText: "one\ntwo\n" }],
	})));
	assert(write === "● Write src/new.ts (new file +2)", `agy_write: ${write}`);

	const search = view(agy("agy_search", { query: "needle", path: join(cwd, "src") }, text(numbered)));
	assert(search.startsWith('● Search "needle" in src\n│ row-1') && !search.includes("row-4"), `agy_search: ${search}`);

	const planned = view(agy("agy_tool", { tool: "update_steps", title: "Update plan (1/3): write tests" }, text(numbered)));
	assert(planned.startsWith("● Plan Update plan (1/3): write tests\n│ row-1") && !planned.includes("row-4"), `agy_tool: ${planned}`);
	const toolError = view(agy("agy_tool", { tool: "manage_task", title: "Run manage_task" }, { ...text(header + "boom"), isError: true }));
	assert(toolError === "● Task\n│ boom", `agy_tool error: ${toolError}`);

	const questions = [{ question: "Which one?", answers: ["B"], status: "answered" }];
	const asked = view(agy("agy_tool", { tool: "ask_question" }, text(numbered, { questions })));
	assert(asked === "● Question\nnative agy result", `questions did not use the native renderer: ${asked}`);
	const replayed = view(agy("agy_tool", { tool: "ask_question" }, text(numbered, { questions }), null));
	assert(replayed.includes("row-8"), `questions were folded without the thin client: ${replayed}`);

	const subagent = view(agy("agy_subagent", { agentRole: "research" }, text("done")));
	assert(subagent.includes("native agy call") && subagent.includes("native agy result"), `agy_subagent: ${subagent}`);

	// Streaming calls can arrive without arguments, content or details.
	for (const name of ["agy_read", "agy_edit", "agy_write", "agy_bash", "agy_search", "agy_tool"]) {
		const pending = new ToolExecutionComponent(name, `test-${name}-pending`, {}, { showImages: false }, {
			name, label: name, description: "test", parameters: {}, ...fakePi.resolveRenderers(name, nativeAgy),
		} as never, fakeUi as never, cwd);
		assert(view(pending).startsWith("○ "), `${name} pending row: ${view(pending)}`);
		pending.updateResult({ content: [] } as never, false);
		assert(view(pending, true).startsWith("● "), `${name} without details: ${view(pending)}`);
	}
	for (const handler of fakePi.events.get("session_start") ?? []) await handler({}, { hasUI: false, cwd });
	console.log("OK  antigravity: agy_* compact rows, native subagent and Q&A, partial input");
}

console.log("\nAll minimal-renderer checks passed.");
