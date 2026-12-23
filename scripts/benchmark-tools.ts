import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";

import {
	AssistantMessageComponent,
	ToolExecutionComponent,
	createBashToolDefinition,
	createEditToolDefinition,
	createFindToolDefinition,
	createGrepToolDefinition,
	createLsToolDefinition,
	createReadToolDefinition,
	createWriteToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { ToolRenderers, ToolRendererResolver } from "@earendil-works/pi-coding-agent";
import { Container } from "@earendil-works/pi-tui";
import { createCodemodeToolDefinition } from "../node_modules/@earendil-works/pi-coding-agent/dist/extensions/codemode/tool.js";
import { initTheme, theme } from "../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js";

type Mode = "baseline" | "minimal";
type ToolDefinition = {
	name: string;
	renderCall?: (...args: any[]) => any;
	renderResult?: (...args: any[]) => any;
	execute?: (...args: any[]) => Promise<any> | any;
	description?: string;
	parameters?: unknown;
};

type AssistantMessage = {
	role: "assistant";
	content: Array<{ type: "text"; text: string } | { type: "thinking"; thinking: string }>;
	stopReason?: string;
	errorMessage?: string;
};

type ToolScenario = {
	name: string;
	args: Record<string, any>;
	result: { content: Array<{ type: "text"; text: string }>; details?: any; isError?: boolean };
};

type BenchmarkCase = {
	name: string;
	componentCount: number;
	firstRenderMs: number;
	warmAvgMs: number;
	tailInvalidateAvgMs: number;
	renderedLines: number;
};

const mode = ((process.argv[2] ?? "baseline") as Mode);
const width = Number(process.argv[3] ?? "120");
const warmRepeats = Number(process.argv[4] ?? "12");
const tailRepeats = Number(process.argv[5] ?? "8");

try {
	Object.defineProperty(process.stdout, "columns", { configurable: true, value: width });
} catch {
	// ignore
}

initTheme("dark", false);

function nowMs(): number {
	return performance.now();
}

function elapsedMs<T>(fn: () => T): { value: T; ms: number } {
	const start = nowMs();
	const value = fn();
	return { value, ms: nowMs() - start };
}

function averageMs(iterations: number, fn: () => void): number {
	let total = 0;
	for (let i = 0; i < iterations; i++) {
		const start = nowMs();
		fn();
		total += nowMs() - start;
	}
	return total / iterations;
}

async function averageMsAsync(iterations: number, fn: () => Promise<void>): Promise<number> {
	let total = 0;
	for (let i = 0; i < iterations; i++) {
		const start = nowMs();
		await fn();
		total += nowMs() - start;
	}
	return total / iterations;
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function buildWorkspace(): string {
	const root = mkdtempSync(join(tmpdir(), "pi-cc-tools-bench-"));
	mkdirSync(join(root, "src"), { recursive: true });
	mkdirSync(join(root, "docs"), { recursive: true });
	mkdirSync(join(root, "tests"), { recursive: true });
	mkdirSync(join(root, ".pi"));
	writeFileSync(join(root, ".pi", "settings.json"), JSON.stringify({ diffRenderer: "plain", expandedPreviewMaxLines: 200 }));

	for (let i = 0; i < 24; i++) {
		writeFileSync(join(root, "src", `module-${i}.ts`), makeTsFile(i));
		writeFileSync(join(root, "docs", `guide-${i}.md`), makeDocFile(i));
	}

	writeFileSync(join(root, "README.md"), makeDocFile(999));
	writeFileSync(join(root, "tests", "sample.test.ts"), makeTsFile(777));
	return root;
}

function makeTsFile(index: number): string {
	const lines: string[] = [];
	lines.push(`export function feature${index}(input: string): string {`);
	lines.push(`\tconst parts = input.split(":");`);
	lines.push(`\tconst id = parts[0] ?? "module-${index}";`);
	lines.push(`\tconst body = parts.slice(1).join(":");`);
	for (let i = 0; i < 80; i++) {
		lines.push(`\tconst row${i} = ${JSON.stringify(`module-${index} line ${i} benchmark payload with alpha beta gamma delta`)};`);
	}
	lines.push(`\treturn [id, body].filter(Boolean).join(" :: ");`);
	lines.push(`}`);
	return lines.join("\n") + "\n";
}

function makeDocFile(index: number): string {
	return [
		`# Benchmark Guide ${index}`,
		"",
		"## Summary",
		"",
		"This benchmark document exists to create realistic read and markdown payloads.",
		"",
		"- item one with some repeated wording for wrapping behavior",
		"- item two with more repeated wording for wrapping behavior",
		"- item three with even more repeated wording for wrapping behavior",
		"",
		"```ts",
		`const example${index} = { status: \"ok\", note: \"benchmark payload\" };`,
		"```",
		"",
		"A long trailing paragraph to give markdown wrapping more material across multiple renders.",
	].join("\n") + "\n";
}

class FakePi {
	renderers: ToolRendererResolver[] = [];

	registerToolRenderer(resolver: ToolRendererResolver): void {
		this.renderers.push(resolver);
	}

	resolveRenderers(name: string, base: ToolRenderers): ToolRenderers | undefined {
		const resolve = (index: number): ToolRenderers | undefined => this.renderers[index]
			? this.renderers[index](name, () => resolve(index + 1)) : base;
		return resolve(0);
	}

	tools = new Map<string, ToolDefinition>();
	events = new Map<string, Array<(...args: any[]) => any>>();
	commands = new Map<string, any>();

	registerTool(definition: ToolDefinition): void {
		this.tools.set(definition.name, definition);
	}

	registerCommand(name: string, command: any): void {
		this.commands.set(name, command);
	}

	registerShortcut(_key: string, _shortcut: any): void {
		// Benchmark harness only needs extension registration side effects.
	}

	on(name: string, handler: (...args: any[]) => any): void {
		const handlers = this.events.get(name) ?? [];
		handlers.push(handler);
		this.events.set(name, handlers);
	}

	getThinkingLevel(): string {
		return "off";
	}

	getAllTools(): ToolDefinition[] {
		return [...this.tools.values()];
	}
}

async function loadToolDefinitions(cwd: string, benchMode: Mode): Promise<{ tools: Map<string, ToolDefinition>; pi?: FakePi }> {
	const natives = new Map<string, ToolDefinition>([
		["read", createReadToolDefinition(cwd)],
		["bash", createBashToolDefinition(cwd)],
		["grep", createGrepToolDefinition(cwd)],
		["find", createFindToolDefinition(cwd)],
		["ls", createLsToolDefinition(cwd)],
		["write", createWriteToolDefinition(cwd)],
		["edit", createEditToolDefinition(cwd)],
		["codemode", createCodemodeToolDefinition()],
	]);
	if (benchMode === "baseline") {
		return { tools: natives };
	}

	const pi = new FakePi();
	const extension = await import("../extensions/index.ts");
	extension.default(pi as any);
	for (const handler of pi.events.get("agent_start") ?? []) {
		await handler({}, {
			hasUI: true,
			cwd,
			ui: { get theme() { return theme; }, setWorkingIndicator() {}, setWorkingMessage() {}, setWorkingVisible() {} },
		});
	}
	const resolved = new Map<string, ToolDefinition>();
	for (const [name, native] of natives) {
		resolved.set(name, { ...native, ...pi.resolveRenderers(name, native as ToolRenderers) });
	}
	return { tools: resolved, pi };
}

function sampleParagraph(seed: number): string {
	return [
		`### Assistant section ${seed}`,
		"",
		"This is a synthetic assistant block used for benchmarking render cost over long histories.",
		"",
		`- point ${seed}a with repeated words repeated words repeated words`,
		`- point ${seed}b with repeated words repeated words repeated words`,
		"",
		"```ts",
		`const value${seed} = { status: \"ok\", payload: \"benchmark\" };`,
		"```",
		"",
		"Final paragraph with enough text to wrap across several terminal lines and trigger markdown layout work.",
	].join("\n");
}

function makeAssistantMessage(seed: number): AssistantMessage {
	return {
		role: "assistant",
		content: [
			{ type: "thinking", thinking: `Thinking through case ${seed}.\n\n${sampleParagraph(seed + 1000)}` },
			{ type: "text", text: sampleParagraph(seed) },
		],
	};
}

function makeDiff(seed: number, lines = 18) {
	const diffLines: Array<{ type: "ctx" | "add" | "del" | "sep"; oldNum: number | null; newNum: number | null; content: string }> = [];
	let oldNum = 1;
	let newNum = 1;
	for (let i = 0; i < lines; i++) {
		if (i > 0 && i % 6 === 0) {
			diffLines.push({ type: "sep", oldNum: null, newNum: 3, content: "" });
			oldNum += 3;
			newNum += 3;
		}
		diffLines.push({ type: "ctx", oldNum, newNum, content: `const stable${seed}_${i} = ${JSON.stringify(`stable-${seed}-${i}`)};` });
		oldNum++;
		newNum++;
		diffLines.push({ type: "del", oldNum, newNum: null, content: `const old${seed}_${i} = ${JSON.stringify(`old-${seed}-${i}`)};` });
		oldNum++;
		diffLines.push({ type: "add", oldNum: null, newNum, content: `const next${seed}_${i} = ${JSON.stringify(`next-${seed}-${i} with benchmark payload`)};` });
		newNum++;
	}
	return {
		lines: diffLines,
		added: lines,
		removed: lines,
		chars: diffLines.reduce((sum, line) => sum + line.content.length, 0),
	};
}

function makeToolScenario(cwd: string, index: number): ToolScenario {
	const selector = index % 6;
	const filePath = join(cwd, "src", `module-${index % 24}.ts`);
	const docPath = join(cwd, "docs", `guide-${index % 24}.md`);
	const diff = makeDiff(index, 10 + (index % 5));
	const diffText = diff.lines.map((line) => `${line.type === "add" ? "+" : line.type === "del" ? "-" : " "}${line.newNum ?? line.oldNum ?? ""} ${line.content}`).join("\n");
	const diffSummary = { added: diff.added, removed: diff.removed, newFile: false };

	switch (selector) {
		case 0:
			return {
				name: "read",
				args: { path: filePath },
				result: {
					content: [{ type: "text", text: makeTsFile(index % 24) }],
					details: { truncation: { truncated: false } },
				},
			};
		case 1:
			return {
				name: "grep",
				args: { pattern: "benchmark payload", path: cwd },
				result: {
					content: [{ type: "text", text: `${filePath}:12:benchmark payload\n${docPath}:4:benchmark payload\n${filePath}:40:benchmark payload` }],
					details: { truncation: { truncated: false } },
				},
			};
		case 2:
			return {
				name: "find",
				args: { pattern: "**/*.ts", path: cwd },
				result: {
					content: [{ type: "text", text: [`src/module-${index % 24}.ts`, `src/module-${(index + 1) % 24}.ts`, `tests/sample.test.ts`].join("\n") }],
				},
			};
		case 3:
			return {
				name: "ls",
				args: { path: cwd },
				result: {
					content: [{ type: "text", text: ["docs/", "src/", "tests/", "README.md"].join("\n") }],
				},
			};
		case 4:
			return {
				name: "write",
				args: { path: filePath, content: makeTsFile((index + 1) % 24) },
				result: {
					content: [{ type: "text", text: `Successfully wrote ${900 + index} bytes to ${filePath}` }],
					details: { diff: diffText, piCcTools: { diffSummary } },
				},
			};
		default:
			return {
				name: "edit",
				args: {
					path: filePath,
					edits: [
						{ oldText: "const parts = input.split(\":\");", newText: "const parts = input.trim().split(\":\");" },
						{ oldText: "return [id, body].filter(Boolean).join(\" :: \" );", newText: "return [id, body].filter(Boolean).join(\" :: \" );" },
					],
				},
				result: {
					content: [{ type: "text", text: `Successfully replaced 2 block(s) in ${filePath}.` }],
					details: {
						diff: diffText,
						firstChangedLine: 1,
						piCcTools: { diffSummary },
					},
				},
			};
	}
}

async function buildToolTree(toolDefinitions: Map<string, ToolDefinition>, cwd: string, count: number): Promise<{ root: Container; tail: any }> {
	const root = new Container();
	const fakeUi = { requestRender() {}, previousLines: [] as string[] };
	let tail: any = null;

	for (let i = 0; i < count; i++) {
		const scenario = makeToolScenario(cwd, i);
		const toolDef = toolDefinitions.get(scenario.name);
		const component = new ToolExecutionComponent(
			scenario.name,
			`tool-${scenario.name}-${i}`,
			scenario.args,
			{ showImages: false },
			toolDef,
			fakeUi as any,
			cwd,
		);
		component.markExecutionStarted();
		component.setArgsComplete();
		component.updateResult(scenario.result as any, false);
		root.addChild(component);
		tail = component;
	}

	await sleep(1200);
	return { root, tail };
}

function buildAssistantTree(count: number, expanded = false): { root: Container; tail: any } {
	const root = new Container();
	let tail: any = null;
	for (let i = 0; i < count; i++) {
		const component = new AssistantMessageComponent(makeAssistantMessage(i) as any, false);
		if (expanded) component.setHideThinkingBlock(false);
		root.addChild(component);
		tail = component;
	}
	return { root, tail };
}

function buildCodemodeTree(toolDefinitions: Map<string, ToolDefinition>, cwd: string, expanded: boolean): { root: Container; tail: ToolExecutionComponent } {
	const root = new Container();
	const definition = toolDefinitions.get("codemode");
	const tail = new ToolExecutionComponent("codemode", "code-bench", { code: 'text("result");' },
		{ showImages: false }, definition as never, { requestRender() {} } as never, cwd);
	tail.setArgsComplete();
	tail.updateResult({
		content: [{ type: "text", text: `{"data":"${"x".repeat(100_000)}"}` }],
		details: { calls: Array.from({ length: 1000 }, (_, index) => ({ id: String(index), name: "read", args: "{}", status: "ok", durationMs: 10 })) },
	} as never, false);
	tail.setExpanded(expanded);
	root.addChild(tail);
	return { root, tail };
}

function buildOutputTree(tools: Map<string, ToolDefinition>, cwd: string, texts: string[], expanded: boolean) {
	const root = new Container();
	const tail = new ToolExecutionComponent("read", "output-bench", { path: "large.txt" },
		{ showImages: false }, tools.get("read") as never, { requestRender() {} } as never, cwd);
	tail.setArgsComplete();
	tail.setExpanded(expanded);
	tail.updateResult({ content: texts.map((text) => ({ type: "text", text })) } as never, false);
	root.addChild(tail);
	return { root, tail };
}

async function runCase(name: string, builder: () => Promise<{ root: Container; tail: any }>): Promise<BenchmarkCase> {
	const built = await builder();
	const { value: firstLines, ms: firstRenderMs } = elapsedMs(() => built.root.render(width));
	await sleep(1200);
	const warmAvgMs = averageMs(warmRepeats, () => {
		built.root.render(width);
	});
	const tailInvalidateAvgMs = averageMs(tailRepeats, () => {
		built.tail?.invalidate?.();
		built.root.render(width);
	});
	return {
		name,
		componentCount: built.root.children.length,
		firstRenderMs,
		warmAvgMs,
		tailInvalidateAvgMs,
		renderedLines: firstLines.length,
	};
}

async function runExecuteBench(toolDefinitions: Map<string, ToolDefinition>, cwd: string, pi?: FakePi) {
	const writeTool = toolDefinitions.get("write");
	const editTool = toolDefinitions.get("edit");
	if (!writeTool?.execute || !editTool?.execute) return null;

	const runWithHooks = async (name: string, toolCallId: string, args: Record<string, any>, tool: ToolDefinition) => {
		const ctx = { cwd } as any;
		for (const handler of pi?.events.get("tool_call") ?? []) {
			await handler({ type: "tool_call", toolName: name, toolCallId, input: args }, ctx);
		}
		const result = await tool.execute?.(toolCallId, args, undefined, undefined, ctx);
		for (const handler of pi?.events.get("tool_result") ?? []) {
			await handler({ type: "tool_result", toolName: name, toolCallId, input: args, content: result.content, details: result.details, isError: false }, ctx);
		}
	};

	const writeFile = join(cwd, "src", "exec-bench-write.ts");
	const editFile = join(cwd, "src", "exec-bench-edit.ts");
	writeFileSync(writeFile, makeTsFile(500));
	writeFileSync(editFile, makeTsFile(501));

	const writeAvgMs = await averageMsAsync(8, async () => {
		const next = makeTsFile(600 + Math.floor(Math.random() * 20));
		await runWithHooks("write", "exec-write", { path: writeFile, content: next }, writeTool);
	});

	const editAvgMs = await averageMsAsync(6, async () => {
		const iteration = Math.floor(Math.random() * 1000);
		writeFileSync(editFile, makeTsFile(700 + iteration));
		await runWithHooks(
			"edit",
			`exec-edit-${iteration}`,
			{
				path: editFile,
				edits: [
					{ oldText: "const parts = input.split(\":\");", newText: "const parts = input.trim().split(\":\");" },
				],
			},
			editTool,
		);
	});

	return { writeAvgMs, editAvgMs };
}

async function runStreamingBench(toolDefinitions: Map<string, ToolDefinition>, cwd: string, pi?: FakePi) {
	// 1. Streaming Chinese thinking (20KB across 100 frames)
	const thinkingMsg: any = {
		role: "assistant", provider: "bench", model: "bench", timestamp: Date.now(),
		content: [{ type: "thinking", thinking: "" }],
	};
	for (const handler of pi?.events.get("message_update") ?? []) {
		await handler({ message: thinkingMsg, assistantMessageEvent: { type: "thinking_start" } }, {});
	}
	const thinkingComp = new AssistantMessageComponent(undefined, true);
	const fullThinking = Array.from({ length: 400 }, (_, i) => `第${i}步：分析插件在长思考流式输出、高频工具更新与中文宽字符折行场景下的渲染性能瓶颈与内存占用。`).join(" ");
	const step = Math.ceil(fullThinking.length / 100);
	const t0 = nowMs();
	for (let i = 1; i <= 100; i++) {
		thinkingMsg.content[0].thinking = fullThinking.slice(0, i * step);
		thinkingComp.updateContent(thinkingMsg, true);
		thinkingComp.render(width);
	}
	const thinkingStream100FramesMs = nowMs() - t0;
	for (const handler of pi?.events.get("message_end") ?? []) {
		await handler({ message: thinkingMsg }, {});
	}

	// 2. Live ANSI bash updates (60 ticks growing to ~376KB)
	const bashTool = toolDefinitions.get("bash");
	const bashComp = new ToolExecutionComponent("bash", "bench-bash-live", { command: "npm test" }, { showImages: false }, bashTool as any, { requestRender() {} } as any, cwd);
	bashComp.markExecutionStarted();
	bashComp.setArgsComplete();
	let bashOut = "";
	const b0 = nowMs();
	for (let i = 0; i < 60; i++) {
		bashOut += Array.from({ length: 100 }, (_, j) => `\x1b[32mPASS\x1b[39m [${i}:${j}] \x1b[90mrunning test suite check item\x1b[39m\n`).join("");
		bashComp.updateResult({ content: [{ type: "text", text: bashOut }] } as any, true);
		bashComp.render(width);
	}
	bashComp.updateResult({ content: [{ type: "text", text: bashOut }], durationMs: 6000 } as any, false);
	const bashLiveAnsi60TicksMs = nowMs() - b0;

	return { thinkingStream100FramesMs, bashLiveAnsi60TicksMs };
}

async function main() {
	const cwd = buildWorkspace();
	try {
		const { tools: toolDefinitions, pi } = await loadToolDefinitions(cwd, mode);
		const executeBench = await runExecuteBench(toolDefinitions, cwd, pi);
		const streamingBench = await runStreamingBench(toolDefinitions, cwd, pi);

		const cases = [
			await runCase("assistant-history-120", async () => buildAssistantTree(120)),
			await runCase("assistant-expanded-120", async () => buildAssistantTree(120, true)),
			await runCase("codemode-large-collapsed", async () => buildCodemodeTree(toolDefinitions, cwd, false)),
			await runCase("codemode-large-expanded", async () => buildCodemodeTree(toolDefinitions, cwd, true)),
			await runCase("output-20000-lines", async () => buildOutputTree(toolDefinitions, cwd, ["entry\n".repeat(20_000)], false)),
			await runCase("output-100k-expanded", async () => buildOutputTree(toolDefinitions, cwd, ["x".repeat(100_000)], true)),
			await runCase("output-2000-blocks", async () => buildOutputTree(toolDefinitions, cwd, Array(2000).fill("entry"), true)),
			await runCase("tool-history-120", async () => buildToolTree(toolDefinitions, cwd, 120)),
			await runCase("tool-history-240", async () => buildToolTree(toolDefinitions, cwd, 240)),
		];

		const output = {
			mode,
			width,
			warmRepeats,
			tailRepeats,
			executeBench,
			streamingBench,
			cases,
			heapUsedMb: Number((process.memoryUsage().heapUsed / 1024 / 1024).toFixed(2)),
		};

		console.log(JSON.stringify(output, null, 2));
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
}

main().catch((error) => {
	console.error(error);
	process.exitCode = 1;
});
