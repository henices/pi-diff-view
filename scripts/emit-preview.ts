import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { initTheme, Theme } from "@earendil-works/pi-coding-agent";
import { colorToHex, parseColor } from "@earendil-works/pi-tui";
import extension from "../index.ts";
import { DiffViewer } from "../viewer.ts";

const WIDTH = 100;
const themePath = resolve(
	process.argv[2] ?? resolve(
		import.meta.dirname,
		"../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/dark.json",
	),
);
const themeJson = JSON.parse(readFileSync(themePath, "utf8"));
function resolveThemeValue(value: unknown, seen = new Set<string>()): unknown {
	if (typeof value !== "string" || !(value in (themeJson.vars ?? {}))) return value;
	if (seen.has(value)) throw new Error(`Circular theme variable reference: ${value}`);
	seen.add(value);
	return resolveThemeValue(themeJson.vars[value], seen);
}
const colors = Object.fromEntries(
	Object.entries(themeJson.colors).map(([name, value]) => [name, resolveThemeValue(value)]),
);

// highlightCode() uses Pi's shared theme. The public Theme constructor lets the
// preview use the exact same custom theme without starting a Pi session.
initTheme("dark", false);
const theme = new Theme(colors as any, colors as any, "truecolor", {
	name: themeJson.name,
	appearance: themeJson.appearance,
});
(globalThis as any)[Symbol.for("@earendil-works/pi-coding-agent:theme")] = theme;

let resolver: any;
let sessionStart: ((event: undefined, ctx: { mode: string }) => Promise<void>) | undefined;
await extension({
	registerToolRenderer(fn: any) {
		resolver = fn;
	},
	registerCommand() {},
	on(name: string, handler: any) {
		if (name === "session_start") sessionStart = handler;
	},
} as any);
// Shiki loads on session_start of a TUI session (index.ts); the preview is such a session.
await sessionStart(undefined, { mode: "tui" });

function rendererFor(name: string): any {
	return resolver(name, () => {
		throw new Error(`No base renderer for ${name}`);
	});
}

function makeContext(args: any): any {
	return {
		args,
		toolCallId: "preview",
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
	};
}

function renderTool(name: string, args: any, result?: any): string[] {
	const renderer = rendererFor(name);
	const context = makeContext(args);
	const components = [renderer.renderCall(args, theme, context)];
	if (result) {
		components.push(renderer.renderResult(result, { expanded: false, isPartial: false }, theme, context));
	}
	return components.flatMap((component) => component.render(WIDTH));
}

const editArgs = { path: "src/greet.ts" };
const editLines = renderTool("edit", editArgs, {
	content: [{ type: "text", text: "Successfully replaced text" }],
	details: {
		diff: [
			' 1 import { readFile } from "node:fs";',
			" 2 ",
			" 3 export function greet(name: string) {",
			'-4   console.log("Hello, " + name);',
			"+4   console.log(`Hello, ${name}!`);",
			" 5 }",
		].join("\n"),
	},
});

const writeLines = renderTool("write", {
	path: "src/config.py",
	content: [
		"DEFAULT_RETRIES = 3",
		"",
		"def connect(url: str):",
		"    if not url:",
		'        raise ValueError("url is required")',
		"    if not url.startswith((\"http://\", \"https://\")):",
		'        raise ValueError("url must be absolute")',
		"    timeout = DEFAULT_RETRIES * 2",
		"    session = build_session(timeout)",
		"    for attempt in range(DEFAULT_RETRIES):",
		"        try:",
		"            return session.post(url, timeout=timeout)",
		"        except TransportError:",
		"            last_error = attempt",
		"    raise ConnectionError(f\"failed after {DEFAULT_RETRIES} attempts\", last_error)",
	].join("\n"),
});

const tick = (ms = 60) => new Promise((resolve) => setTimeout(resolve, ms));

let lines: string[];
if (process.env.PI_DIFF_VIEWER_PREVIEW === "1") {
	// /diff viewer preview: list view plus two detail views of the same working tree.
	const files = [
		{
			path: "src/greet.ts",
			marker: "M",
			added: 1,
			removed: 1,
			display: [
				' 1 import { readFile } from "node:fs";',
				" 2 ",
				" 3 export function greet(name: string) {",
				'-4   console.log("Hello, " + name);',
				"+4   console.log(`Hello, ${name}!`);",
				" 5 }",
			].join("\n"),
		},
		{
			path: "docs/notes.md",
			marker: "A",
			added: 4,
			removed: 0,
			display: "+1 # Notes\n+2 \n+3 - fold context with ctrl+o\n+4 - jump changes with n/p",
			allAdditions: true,
		},
		{ path: "legacy/old.txt", marker: "D", added: 0, removed: 2, display: "-1 deprecated\n-2 removed" },
	];
	const viewer = new DiffViewer({
		tui: { requestRender() {}, terminal: { rows: 26 } },
		theme,
		keybindings: { matches: () => false },
		done: () => {},
		cwd: process.cwd(),
		repo: true,
		changes: files,
		turns: [
			{
				index: 0,
				prompt: "add a greeting helper",
				files: [files[0]!],
			},
		],
		commits: [
			{ sha: "9af53ab2c3d4e5f60718293a4b5c6d7e8f9012a", subject: "Second commit (hunk modification)", author: "Dev", date: "2026-02-02" },
			{ sha: "1a2b3c4d5e6f708192a3b4c5d6e7f809a1b2c3d", subject: "Initial commit", author: "Dev", date: "2026-02-01" },
		],
	});
	const list = viewer.render(WIDTH);
	viewer.handleInput("\r");
	await tick();
	const detail = viewer.render(WIDTH);
	viewer.handleInput("\x1b[C");
	await tick();
	const nextFile = viewer.render(WIDTH);
	viewer.handleInput("\x1b");
	viewer.handleInput("\t");
	const turns = viewer.render(WIDTH);
	lines = [...list, "", ...detail, "", ...nextFile, "", ...turns];
} else {
	lines = [...editLines, "", ...writeLines];
}
process.stdout.write(
	JSON.stringify({
		ansi: lines.join("\n"),
		cols: WIDTH,
		rows: lines.length,
		background: colorToHex(parseColor(themeJson.export?.pageBg ?? "#1e1e1e")),
		foreground: colorToHex(parseColor(colors.text ?? "#abb2bf")),
		theme: themeJson.name,
	}),
);
