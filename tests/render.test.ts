import assert from "node:assert/strict";
import test from "node:test";
import { initTheme, ToolExecutionComponent } from "@earendil-works/pi-coding-agent";
import {
	backgroundAnsi,
	type Color,
	colorToOkhsl,
	foregroundAnsi,
	getKeybindings,
	indexedColor,
	KeybindingsManager,
	rgbColor,
	setKeybindings,
	stripTerminalSequences,
	visibleWidth,
} from "@earendil-works/pi-tui";
import extension from "../index.ts";
import { highlighterFor } from "../syntax.ts";
import {
	type CodeHighlighter,
	colorDiff,
	contrastRatio,
	diffSummary,
	limitDiff,
	moreLinesNotice,
	toolHeader,
	writeDiff,
} from "../render.ts";

initTheme("dark", false);

const theme = {
	getColorMode: () => "truecolor" as const,
	colors: {
		toolDiffAdded: rgbColor(0, 255, 0),
		toolDiffRemoved: rgbColor(255, 0, 0),
		toolPendingBg: rgbColor(40, 40, 40),
		toolSuccessBg: rgbColor(30, 50, 30),
		toolErrorBg: rgbColor(60, 30, 30),
		toolTitle: rgbColor(240, 240, 240),
		toolOutput: rgbColor(180, 180, 180),
		syntaxComment: rgbColor(100, 100, 100),
		syntaxKeyword: rgbColor(200, 120, 220),
		syntaxFunction: rgbColor(100, 170, 240),
		syntaxVariable: rgbColor(220, 110, 120),
		syntaxString: rgbColor(150, 200, 120),
		syntaxNumber: rgbColor(210, 150, 100),
		syntaxType: rgbColor(230, 190, 120),
		syntaxOperator: rgbColor(90, 180, 190),
		syntaxPunctuation: rgbColor(180, 180, 180),
	},
	fg: (color: string, text: string) => `[${color}]${text}[/${color}]`,
	bold: (text: string) => `\x1b[1m${text}\x1b[22m`,
	style: (text: string, options: { bg: Color }) =>
		`${backgroundAnsi(options.bg, "truecolor")}${text}\x1b[49m`,
};
const escape = (text: string) => text.replace(/[[\]]/g, "\\$&");
const syntax: CodeHighlighter = (code) => code.split("\n").map((line) => `<syntax>${line}</syntax>`);
const plainTheme = { ...theme, fg: (_color: string, text: string) => text };

function context(overrides: Record<string, unknown> = {}) {
	return {
		args: {},
		toolCallId: "test",
		invalidate() {},
		lastComponent: undefined,
		state: {},
		cwd: "/workspace",
		executionStarted: true,
		argsComplete: true,
		isPartial: false,
		expanded: false,
		showImages: false,
		isError: false,
		durationMs: 1,
		outputPad: 1,
		...overrides,
	};
}

/** Runs the extension factory the way Pi does for a TUI session: registers, then emits session_start. */
async function startTuiSession(options: { registerToolRenderer?: (fn: any) => void; on?: (name: string, handler: any) => void } = {}): Promise<void> {
	let start: ((event: any, ctx: any) => Promise<void>) | undefined;
	await extension({
		registerToolRenderer: options.registerToolRenderer ?? (() => {}),
		registerCommand() {},
		on(name: string, handler: any) {
			if (name === "session_start") start = handler;
			options.on?.(name, handler);
		},
	} as any);
	await start(undefined, { mode: "tui" });
}

async function getRenderer(name: string, next?: () => any): Promise<any> {
	let resolver: any;
	await startTuiSession({
		registerToolRenderer(fn: any) {
			resolver = fn;
		},
	});
	return resolver(name, next ?? (() => {
		throw new Error("the base edit/write renderer should not be needed");
	}));
}

test("renders unified gutters and syntax-colors only new-side rows", () => {
	const output = colorDiff(" 1 same\n-2 old\n+2 new", theme, 100, syntax);
	assert.match(output, /\[toolDiffContext]1\[\/toolDiffContext] {3}<syntax>same<\/syntax>/);
	assert.match(output, /\x1b\[48;[0-9;]+m\x1b\[38;[0-9;]+m2- {2}/);
	assert.match(output, /\x1b\[48;[0-9;]+m\x1b\[38;[0-9;]+m2\+ {2}/);
	assert.match(output, /\x1b\[1mold\x1b\[22m/, "removed words reuse the row surface and are bold");
	assert.match(output, /<syntax>new<\/syntax>/);
	assert.doesNotMatch(output, /<syntax>old<\/syntax>/);
	assert.doesNotMatch(output, /│/, "no gutter bar");
});

test("overlays added-word emphasis on syntax tokens", () => {
	const highlight: CodeHighlighter = (code) => code.split("\n").map((line) =>
		line.split(" ").map((word) => `${foregroundAnsi(rgbColor(100, 170, 240), "truecolor")}${word}\x1b[39m`).join(" "),
	);
	const output = colorDiff("-1 const old = 1;\n+1 const newValue = 2;", plainTheme, 100, highlight);
	assert.match(output, /\x1b\[1m(?:\x1b\[[0-9;]*m)*newValue(?:\x1b\[[0-9;]*m)*\x1b\[22m/);
	assert.equal(stripTerminalSequences(output).split("\n")[1], "1+  const newValue = 2;" + " ".repeat(77));
});

test("keeps word emphasis when Chalk styling is disabled", () => {
	const unstyledTheme = { ...plainTheme, bold: (text: string) => text };
	const output = colorDiff("-1 old\n+1 new", unstyledTheme, 100);
	assert.match(output, /\x1b\[1mold\x1b\[22m/);
	assert.match(output, /\x1b\[1mnew\x1b\[22m/);
});

test("does not apply word emphasis to unpaired multi-line changes", () => {
	const output = colorDiff("-1 old\n+2 new\n+3 extra", theme, 100);
	assert.doesNotMatch(output, /\x1b\[1m/);
});

test("preserves whitespace-only edits without inventing word emphasis", () => {
	const output = colorDiff("-1 const  x = 1;\n+1 const x = 1;", theme, 100);
	const plain = stripTerminalSequences(output);
	assert.match(plain, /const  x = 1;/);
	assert.match(plain, /const x = 1;/);
	assert.doesNotMatch(output, /\x1b\[1m/);
});

test("tokenizes the new-side source as one block and colors context and added rows with it", () => {
	const sources: string[] = [];
	const block: CodeHighlighter = (code) => {
		sources.push(code);
		return code.split("\n").map((line) => `<block>${line}</block>`);
	};
	const output = colorDiff(" 1 const x = 1;\n-2 gone\n+2 const y = 2;", theme, 100, block);
	assert.deepEqual(sources, ["const x = 1;\nconst y = 2;"]);
	assert.match(output, /<block>const x = 1;<\/block>/);
	assert.match(output, /<block>const y = 2;<\/block>/);
});

test("draws added rows in syntax colors in edit and all-additions views", () => {
	const diff = " 1 keep\n-2 gone\n+2 const added = 1;";
	for (const allAdditions of [false, true]) {
		const output = colorDiff(diff, theme, 100, syntax, allAdditions);
		assert.match(output, /<syntax>const added = 1;<\/syntax>/);
		assert.doesNotMatch(output, /<syntax>gone<\/syntax>/, "removed rows never read the syntax output");
		assert.match(output, /\x1b\[1mgone\x1b\[22m/, "word emphasis survives on the removed row");
	}
});

test("reuses theme backgrounds without deriving new row colors", () => {
	const editBackground = backgroundAnsi(theme.colors.toolSuccessBg, "truecolor");
	const writeBackground = backgroundAnsi(theme.colors.toolPendingBg, "truecolor");
	const removedBackground = backgroundAnsi(theme.colors.toolErrorBg, "truecolor");
	const edit = colorDiff("+1 const", plainTheme, 100);
	const write = colorDiff("+1 const", plainTheme, 100, undefined, true);
	const removed = colorDiff("-1 const", plainTheme, 100);
	assert.match(edit, new RegExp(escape(editBackground)));
	assert.match(write, new RegExp(escape(writeBackground)));
	assert.match(removed, new RegExp(escape(removedBackground)));
	assert.doesNotMatch(write, new RegExp(escape(editBackground)));
});

test("protects edit and write syntax token contrast in truecolor and ANSI-256", () => {
	for (const mode of ["truecolor", "256color"] as const) {
		for (const allAdditions of [false, true]) {
			const modeTheme = {
				...plainTheme,
				getColorMode: () => mode,
				style: (text: string, options: { bg: Color }) => `${backgroundAnsi(options.bg, mode)}${text}\x1b[49m`,
			};
			const lowContrast = rgbColor(45, 60, 45);
			const highlight: CodeHighlighter = (code) =>
				code.split("\n").map((line) => `${foregroundAnsi(lowContrast, mode)}${line}\x1b[39m`);
			const output = colorDiff("+1 const", modeTheme, 100, highlight, allAdditions);
			const foregroundPattern = mode === "truecolor" ? /\x1b\[38;2;(\d+);(\d+);(\d+)m/g : /\x1b\[38;5;(\d+)m/g;
			const backgroundPattern = mode === "truecolor" ? /\x1b\[48;2;(\d+);(\d+);(\d+)m/ : /\x1b\[48;5;(\d+)m/;
			const foregroundMatch = [...output.matchAll(foregroundPattern)].at(-1);
			const backgroundMatch = output.match(backgroundPattern);
			assert.ok(foregroundMatch && backgroundMatch);
			const foreground = mode === "truecolor"
				? rgbColor(Number(foregroundMatch[1]), Number(foregroundMatch[2]), Number(foregroundMatch[3]))
				: indexedColor(Number(foregroundMatch[1]));
			const background = mode === "truecolor"
				? rgbColor(Number(backgroundMatch[1]), Number(backgroundMatch[2]), Number(backgroundMatch[3]))
				: indexedColor(Number(backgroundMatch[1]));
			const surface = allAdditions ? modeTheme.colors.toolPendingBg : modeTheme.colors.toolSuccessBg;
			assert.equal(backgroundMatch[0], backgroundAnsi(surface, mode), "syntax uses the tool's original surface");
			assert.ok(contrastRatio(foreground, background) >= 4.5, `${mode} syntax token remains readable`);
			if (mode === "truecolor") {
				const before = colorToOkhsl(lowContrast);
				const after = colorToOkhsl(foreground);
				assert.ok(Math.abs(after.h - before.h) < 1, "contrast protection preserves token hue");
				assert.ok(Math.abs(after.s - before.s) < 0.01, "contrast protection preserves token saturation");
				assert.ok(after.l > before.l, "only the perceived lightness needs to increase");
			}
		}
	}
});

test("raises changed-line foreground colors to the contrast target", () => {
	const background = theme.colors.toolSuccessBg;
	const ansiTheme = {
		...plainTheme,
		colors: { ...plainTheme.colors, toolOutput: rgbColor(0, 0, 0) },
	};
	const output = colorDiff("+1 const", ansiTheme, 100);
	const match = output.match(/\x1b\[38;2;(\d+);(\d+);(\d+)m/);
	assert.ok(match);
	const foreground = rgbColor(Number(match[1]), Number(match[2]), Number(match[3]));
	assert.ok(contrastRatio(foreground, background) >= 4.5);
});

test("falls back to black or white when toolTitle cannot meet contrast", () => {
	const background = theme.colors.toolSuccessBg;
	const fallbackTheme = {
		...plainTheme,
		colors: {
			...plainTheme.colors,
			toolOutput: rgbColor(30, 30, 30),
			toolTitle: rgbColor(30, 30, 30),
		},
	};
	const output = colorDiff("+1 const", fallbackTheme, 100);
	const match = output.match(/\x1b\[38;2;(\d+);(\d+);(\d+)m/);
	assert.ok(match);
	const foreground = rgbColor(Number(match[1]), Number(match[2]), Number(match[3]));
	assert.ok(contrastRatio(foreground, background) >= 4.5);
});

test("applies contrast protection after ANSI-256 quantization", () => {
	const ansiTheme = {
		...plainTheme,
		colors: { ...plainTheme.colors, toolOutput: rgbColor(0, 0, 0) },
		getColorMode: () => "256color" as const,
		style: (text: string, options: { bg: Color }) => `${backgroundAnsi(options.bg, "256color")}${text}\x1b[49m`,
	};
	const output = colorDiff("+1 const", ansiTheme, 100);
	assert.doesNotMatch(output, /\x1b\[38;2;/);
	const foregroundMatch = output.match(/\x1b\[38;5;(\d+)m/);
	const backgroundMatch = output.match(/\x1b\[48;5;(\d+)m/);
	assert.ok(foregroundMatch && backgroundMatch);
	const foreground = indexedColor(Number(foregroundMatch[1]));
	const quantizedBackground = indexedColor(Number(backgroundMatch[1]));
	assert.ok(contrastRatio(foreground, quantizedBackground) >= 4.5);
});

test("falls back to Pi scope colors for unknown themes", async () => {
	await getRenderer("edit");
	const highlight = highlighterFor("demo.ts", { ...theme, name: "flow-unknown-custom" })!;
	const output = highlight("const n = 1;")[0];
	assert.match(output, /\x1b\[38;2;200;120;220mconst/);
});

test("uses the matching Shiki theme for known Pi themes", async () => {
	await getRenderer("edit");
	const highlight = highlighterFor("demo.ts", { ...theme, name: "flow-solarized-dark" })!;
	const output = highlight("const n = 1;")[0];
	assert.match(output, /\x1b\[38;2;147;161;161mconst/);
	assert.doesNotMatch(output, /200;120;220mconst/);
});

test("emits Shiki tokens in the active terminal color mode", async () => {
	await getRenderer("edit");
	const highlight = highlighterFor("demo.ts", {
		...theme,
		name: "flow-solarized-dark",
		getColorMode: () => "256color" as const,
	})!;
	const output = highlight("const n = 1;")[0];
	assert.match(output, /\x1b\[38;5;/);
	assert.doesNotMatch(output, /\x1b\[38;2;/);
});

test("composites RGBA Shiki token and theme background colors without crashing", async () => {
	await getRenderer("edit");
	for (const [name, code] of [
		["flow-synthwave84", 'const x = { foo: "bar" } as const;'],
		["flow-nord", "const n = 1;"],
	] as const) {
		const highlight = highlighterFor("demo.ts", { ...theme, name })!;
		let output = "";
		assert.doesNotThrow(() => {
			output = highlight(code)[0];
		}, name);
		assert.match(output, /\x1b\[38;2;/);
	}
});

test("wraps long context lines beside the gutter like changed lines", () => {
	const width = 20;
	const lines = colorDiff(` 1 ${"a".repeat(30)}`, plainTheme, width).split("\n");
	assert.equal(lines.length, 2);
	assert.match(lines[0], /^1 {3}a+$/);
	assert.equal(visibleWidth(lines[0]), width);
	assert.match(lines[1], /^ {4}a+$/, "continuation rows are indented by the gutter width");
	assert.ok(visibleWidth(lines[1]) <= width);
});

test("wraps long changed lines without orphaning the sign and keeps continuations aligned", () => {
	const width = 20;
	const lines = colorDiff(`+1 ${"a".repeat(30)}`, plainTheme, width).split("\n");
	assert.equal(lines.length, 2);
	assert.equal(stripTerminalSequences(lines[0]), `1+  ${"a".repeat(16)}`);
	assert.equal(stripTerminalSequences(lines[1]), `    ${"a".repeat(14)}${" ".repeat(2)}`, "wrapped rows indent past the sign inside the background");
	for (const line of lines) {
		assert.equal(visibleWidth(line), width);
		assert.match(line, /\x1b\[48;/);
	}
});

test("tokenizes each hunk separately and never feeds the ... separator to Shiki", () => {
	const sources: string[] = [];
	const block: CodeHighlighter = (code) => {
		sources.push(code);
		return code.split("\n");
	};
	const diff = " 1 /* open\n-2 old\n    ...\n 9 closed */\n+10 new";
	colorDiff(diff, theme, 100, block);
	assert.deepEqual(sources, ["/* open", "closed */\nnew"]);
});

test("collapsed rows are the prefix of the expanded rendering", () => {
	const paired = "+1 a\n-2 old word\n+2 new word\n 3 tail";
	const unpaired = "+1 a\n-2 old word\n+2 new word\n+3 more";
	for (const diff of [paired, unpaired]) {
		const expanded = colorDiff(diff, theme, 100).split("\n");
		const collapsed = limitDiff(diff, false, 2, theme, 100).split("\n");
		assert.deepEqual(collapsed.slice(0, 2), expanded.slice(0, 2));
	}
	assert.match(limitDiff(paired, false, 2, theme, 100), /\x1b\[1m/, "word emphasis survives the cut");
	assert.doesNotMatch(limitDiff(unpaired, false, 2, theme, 100), /\x1b\[1m/, "a 1:2 block stays plain after the cut too");
});

test("renders only the collapsed prefix instead of the whole diff", () => {
	const seen: string[] = [];
	const block: CodeHighlighter = (code) => {
		seen.push(code);
		return code.split("\n");
	};
	const diff = Array.from({ length: 50 }, (_, i) => ` ${i + 1} line${i + 1}`).join("\n");
	limitDiff(diff, false, 10, theme, 100, block);
	assert.equal(seen.length, 1);
	assert.equal(seen[0].split("\n").length, 12, "prefix plus two lines of lookahead");
});

test("pads changed and wrapped rows to the same available width", () => {
	for (const [diff, width] of [
		["-1 x\n+2 longer", 20],
		["+1 abcdefghij", 10],
	] as const) {
		const lines = colorDiff(diff, plainTheme, width).split("\n");
		for (const line of lines) {
			assert.equal(visibleWidth(line), width);
			assert.match(line, /\x1b\[48;/);
		}
	}
});

test("shows pi-diff-style change statistics", () => {
	assert.equal(
		diffSummary("-2 old\n+2 new\n+3 another", theme),
		"[toolDiffAdded]+2[/toolDiffAdded] [toolDiffRemoved]-1[/toolDiffRemoved]",
	);
});

test("limits collapsed output and reveals every line when expanded", () => {
	const diff = "+1 one\n+2 two\n+3 three";
	const collapsed = limitDiff(diff, false, 2, theme, 100).split("\n");
	assert.equal(collapsed.length, 2, "only the prefix rows; the notice is the component's footer");
	assert.equal(limitDiff(diff, true, 2, theme, 100), colorDiff(diff, theme, 100));
});

test("formats the truncation notice pi-style but without the leading ellipsis", () => {
	assert.match(
		moreLinesNotice(1, theme),
		/\[muted]\(1 more lines,\[\/muted] \[dim]ctrl\+o\[\/dim]\[muted] to expand\[\/muted]\[muted]\)\[\/muted]/,
	);
	assert.equal(moreLinesNotice(1, plainTheme), "(1 more lines, ctrl+o to expand)");
});

test("shows the installed app.tools.expand binding, overriding pi's default", () => {
	const previous = getKeybindings();
	try {
		setKeybindings(
			new KeybindingsManager(
				{ "app.tools.expand": { defaultKeys: "ctrl+o" } },
				// Multiple bound keys render joined, the way pi's keyText formats them.
				{ "app.tools.expand": ["ctrl+e", "ctrl+g"] },
			),
		);
		assert.equal(moreLinesNotice(1, plainTheme), "(1 more lines, ctrl+e/ctrl+g to expand)");
	} finally {
		setKeybindings(previous);
	}
});

test("separates the collapsed footer from the diff body with a blank row", async () => {
	const renderer = await getRenderer("write");
	const component = renderer.renderCall(
		{ path: "demo.ts", content: Array.from({ length: 12 }, (_, i) => `line ${i + 1}`).join("\n") },
		theme,
		context({ args: { path: "demo.ts" } }),
	);
	const lines = component.render(100);
	const notice = lines.findIndex((line) => line.includes("more lines"));
	assert.ok(notice > 0, "collapsed write shows the expansion notice");
	assert.equal(stripTerminalSequences(lines[notice - 1]), "", "a blank row sits between the body and the notice");
	assert.match(stripTerminalSequences(lines[notice + 1]), /─/, "the notice sits directly on the bottom rule");
});

test("formats write content with stable line numbers and no phantom final line", () => {
	assert.equal(writeDiff("one\n\ntwo\n"), "+1 one\n+2 \n+3 two");
	assert.equal(writeDiff(""), "");
});

test("uses a native pi-diff tool header without tree markers", () => {
	const output = toolHeader("edit", { path: "src/greet.ts" }, theme);
	assert.match(output, /edit/);
	assert.match(output, /src\/greet\.ts/);
	assert.doesNotMatch(output, /⏺|⎿|Update/);
});

test("uses the background-free self shell only for edit and write", async () => {
	assert.equal((await getRenderer("edit")).renderShell, "self");
	assert.equal((await getRenderer("write")).renderShell, "self");

	const baseRenderer = { renderShell: "default" };
	assert.equal(await getRenderer("bash", () => baseRenderer), baseRenderer);
});

test("renders top statistics and no misleading footer line", async () => {
	const renderer = await getRenderer("edit");
	const component = renderer.renderResult(
		{ content: [{ type: "text", text: "ok" }], details: { diff: "-7 old\n+7 new" } },
		{ expanded: false, isPartial: false },
		theme,
		context(),
	);
	const lines = component.render(100);
	const output = lines.join("\n");
	assert.match(lines[0], /\[toolDiffAdded\]\+1/);
	assert.match(lines[0], /\[toolDiffRemoved\]-1/);
	assert.match(lines[1], /─/);
	assert.doesNotMatch(output, /▌/);
	assert.doesNotMatch(output, /at line/);
	assert.match(output, /\x1b\[48;[0-9;]+m\x1b\[38;[0-9;]+m7- {2}/);
	assert.match(output, /\x1b\[48;[0-9;]+m\x1b\[38;[0-9;]+m7\+ {2}/);
	assert.match(output, /\x1b\[48;/);
	assert.doesNotMatch(output, /⏺|⎿/);
});

test("renders write additions in syntax colors on the addition background", async () => {
	const renderer = await getRenderer("write");
	const call = renderer.renderCall(
		{ path: "demo.ts", content: "const n = 1;\n" },
		theme,
		context({ args: { path: "demo.ts" } }),
	);
	const output = call.render(100).join("\n");
	assert.match(output, /write/);
	assert.doesNotMatch(output, /▌/);
	assert.match(output, /\x1b\[48;[0-9;]+m\x1b\[38;[0-9;]+m1\+ {2}/, "sign rides on the line number inside the background");
	const foregrounds = [...output.matchAll(/\x1b\[38;[0-9;]+m/g)].map((match) => match[0]);
	assert.ok(new Set(foregrounds).size > 1, "added rows carry per-token syntax colors");
	assert.match(output, /\x1b\[48;/, "expected an addition background");
	assert.doesNotMatch(output, /⏺|⎿/);
	assert.deepEqual(
		renderer.renderResult(
			{ content: [{ type: "text", text: "ok" }] },
			{ expanded: false, isPartial: false },
			theme,
			context(),
		).render(100),
		[],
	);
});

test("keeps monochrome additions when the file type has no language", async () => {
	const renderer = await getRenderer("write");
	const call = renderer.renderCall(
		{ path: "demo.txt", content: "const n = 1;\n" },
		theme,
		context({ args: { path: "demo.txt" } }),
	);
	const output = call.render(100).join("\n");
	assert.match(output, /\x1b\[48;[0-9;]+m\x1b\[38;[0-9;]+m1\+ {2}/, "sign rides on the line number inside the background");
	const foregrounds = [...output.matchAll(/\x1b\[38;[0-9;]+m/g)].map((match) => match[0]);
	assert.equal(new Set(foregrounds).size, 1, "no language means one adjusted toolOutput color");
	assert.match(output, /\x1b\[48;/, "expected an addition background");
});

test("renders restored write content when argsComplete is false", async () => {
	const renderer = await getRenderer("write");
	const component = renderer.renderCall(
		{ path: "restored.ts", content: "const restored = true;\n" },
		theme,
		context({ argsComplete: false }),
	);
	const output = component.render(100).join("\n");
	assert.match(output, /const restored = true;/);
});

test("expands streamed write content on mouse click and follows later deltas", async () => {
	const renderer = await getRenderer("write");
	const initial = Array.from({ length: 12 }, (_, i) => `line ${i + 1}`).join("\n");
	const tool = new ToolExecutionComponent(
		"write",
		"streaming-write",
		{ path: "demo.txt", content: initial },
		{},
		renderer,
		{ requestRender() {} } as any,
		"/workspace",
	);
	const mouseEvent = () => {
		const lines = tool.render(100);
		return {
			type: "click" as const,
			button: "left" as const,
			x: 2,
			y: 2,
			screenX: 2,
			screenY: 2,
			width: 100,
			height: lines.length,
			shift: false,
			alt: false,
			ctrl: false,
		};
	};
	const click = () => tool.handleMouse(mouseEvent());
	const output = () => tool.render(100).join("\n");

	assert.doesNotMatch(output(), /line 12/);
	assert.equal(click()?.handled, true, "the extension handles clicks before a result exists");
	assert.match(output(), /line 12/);

	const updated = `${initial}\nline 13\nline 14`;
	tool.updateArgs({ path: "demo.txt", content: updated });
	assert.match(output(), /line 14/, "new argument deltas remain expanded without another click");

	tool.setExpanded(true);
	assert.match(output(), /line 14/);
	tool.setExpanded(false);
	assert.doesNotMatch(output(), /line 14/, "host keyboard expansion still overrides the local click state");

	click();
	tool.updateResult({ content: [{ type: "text", text: "ok" }], details: {} });
	assert.match(output(), /line 14/, "completion preserves the streaming expansion");
	click();
	assert.doesNotMatch(output(), /line 14/, "completed writes still collapse on the next click");

	const event = mouseEvent();
	tool.handleMouse(event);
	tool.handleMouse(event);
	assert.doesNotMatch(output(), /line 14/, "two clicks before a frame both apply");
});

test("shows tool errors without diff styling", async () => {
	const renderer = await getRenderer("edit");
	const component = renderer.renderResult(
		{ content: [{ type: "text", text: "Could not edit file" }] },
		{ expanded: false, isPartial: false },
		theme,
		context({ isError: true }),
	);
	const output = component.render(100).join("\n");
	assert.match(output, /\[error\]Could not edit file/);
	assert.doesNotMatch(output, /\x1b\[48;/);
});

test("ANSI unified rendering stays within narrow widths, including CJK", async () => {
	const renderer = await getRenderer("edit");
	const component = renderer.renderResult(
		{ content: [], details: { diff: "+1 const 消息 = '非常长的一行中文代码';" } },
		{ expanded: false, isPartial: false },
		plainTheme,
		context({ args: { path: "demo.ts" } }),
	);
	assert.equal(typeof component.render, "function");
	for (const line of component.render(24)) {
		assert.ok(visibleWidth(line) <= 24);
	}
});

test("keeps Shiki across session switches and disposes it on quit", async () => {
	const handlers: Record<string, (event: any, ctx: any) => Promise<void>> = {};
	await extension({
		registerToolRenderer() {},
		registerCommand() {},
		on(name: string, handler: (event: any, ctx: any) => Promise<void>) {
			handlers[name] = handler;
		},
	} as any);
	const shutdown = (reason: string) => handlers.session_shutdown({ reason });
	const start = (mode: string) => handlers.session_start(undefined, { mode });
	await start("tui");
	const highlight = highlighterFor("demo.ts", theme)!;
	for (const reason of ["new", "resume", "fork"]) {
		await shutdown(reason);
		assert.equal(highlight("const n = 1;").length, 1, `highlighter survives ${reason}`);
		await start("tui");
	}
	await shutdown("quit");
	assert.throws(() => highlight("const n = 1;"), /not initialized/);
	await start("tui"); // a later TUI session loads a fresh highlighter
	assert.equal(highlighterFor("demo.ts", theme)!("const n = 1;").length, 1);
	await getRenderer("edit");
});

test("loads Shiki only for TUI sessions, so headless children skip the ~0.7 s startup cost", async () => {
	const { disposeSyntaxHighlighter } = await import("../syntax.ts");
	await disposeSyntaxHighlighter();
	const handlers: Record<string, (event: any, ctx: any) => Promise<void>> = {};
	await extension({
		registerToolRenderer() {},
		registerCommand() {},
		on(name: string, handler: (event: any, ctx: any) => Promise<void>) {
			handlers[name] = handler;
		},
	} as any);
	const uninitialized = () => assert.throws(() => highlighterFor("demo.ts", theme)!("const n = 1;"), /not initialized/);
	uninitialized(); // the factory itself does not load Shiki
	for (const mode of ["print", "json", "rpc"]) {
		await handlers.session_start(undefined, { mode });
		uninitialized();
	}
	await handlers.session_start(undefined, { mode: "tui" });
	assert.equal(highlighterFor("demo.ts", theme)!("const n = 1;").length, 1);
});

test("renders plain diff without throwing during /reload before session_start reloads Shiki, then highlights once ready", async () => {
	const handlers: Record<string, (event: any, ctx: any) => Promise<void>> = {};
	let resolveRenderer: ((toolName: string, next: () => undefined) => any) | undefined;
	await extension({
		registerToolRenderer(fn: any) {
			resolveRenderer = fn;
		},
		registerCommand() {},
		on(name: string, handler: (event: any, ctx: any) => Promise<void>) {
			handlers[name] = handler;
		},
	} as any);
	await handlers.session_shutdown({ reason: "reload" }, {});
	const renderer = resolveRenderer!("edit", () => undefined);
	const component = renderer.renderResult(
		{ details: { diff: " 1 const answer = 42;\n+2 const next = 43;" } },
		{ expanded: true, isPartial: false },
		theme,
		context({ args: { path: "demo.ts" } }),
	);
	const beforeReady = component.render(60);
	const contextBefore = beforeReady.find((line: string) => stripTerminalSequences(line).includes("const answer = 42;"));
	assert.ok(contextBefore, "unhighlighted frame must still render the context line");
	assert.ok(!contextBefore.includes("\x1b[38;"), "unhighlighted context line must not carry Shiki SGR");
	await handlers.session_start({ reason: "reload" }, { mode: "tui" });
	const afterReady = component.render(60);
	assert.notDeepEqual(afterReady, beforeReady, "post-session_start frame must not reuse unhighlighted cache");
	const contextAfter = afterReady.find((line: string) => stripTerminalSequences(line).includes("const answer = 42;"));
	assert.ok(contextAfter?.includes("\x1b[38;"), "post-session_start context line must be syntax-highlighted");
});

test("PI_DIFF_VIEW_DEBUG: \"0\" and empty are off, any other value logs the registration line", async () => {
	const prev = process.env.PI_DIFF_VIEW_DEBUG;
	const lines: string[] = [];
	const orig = console.error;
	console.error = (...args: unknown[]) => { lines.push(args.map(String).join(" ")); };
	try {
		const load = () => extension({ registerToolRenderer() {}, registerCommand() {}, on() {} } as any);
		for (const value of ["0", ""]) {
			lines.length = 0;
			process.env.PI_DIFF_VIEW_DEBUG = value;
			await load();
			assert.deepEqual(lines, [], `DEBUG=${JSON.stringify(value)} must stay silent`);
		}
		lines.length = 0;
		process.env.PI_DIFF_VIEW_DEBUG = "1";
		await load();
		assert.deepEqual(lines, ["[pi-diff-view] registered: edit/write unified diff renderer"]);
	} finally {
		console.error = orig;
		if (prev === undefined) delete process.env.PI_DIFF_VIEW_DEBUG;
		else process.env.PI_DIFF_VIEW_DEBUG = prev;
	}
});

test("a dispose that races a load does not strand a half-initialized highlighter", async () => {
	const { disposeSyntaxHighlighter, initializeSyntaxHighlighter } = await import("../syntax.ts");
	await disposeSyntaxHighlighter();
	const loading = initializeSyntaxHighlighter();
	await disposeSyntaxHighlighter();
	await loading;
	const highlight = highlighterFor("demo.ts", theme)!;
	assert.throws(() => highlight("const n = 1;"), /not initialized/, "the raced load must not install itself");
	await initializeSyntaxHighlighter();
	assert.equal(highlight("const n = 1;").length, 1);
});
