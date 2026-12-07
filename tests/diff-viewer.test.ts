import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import test from "node:test";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import {
	addedLineNumbers,
	changesOnlyLines,
	foldDisplayLines,
	fullFileDisplay,
	parseDisplayLine,
	plainDisplayLines,
	tooLargeForFullView,
	unifiedToDisplay,
} from "../diff-format.ts";
import { commitFiles, commitLog, parseLog, parseNameStatus, parseNumstat, parseStatusZ, repoRoot, workingTreeFiles } from "../git.ts";
import type { DiffTheme } from "../render.ts";
import { extractTurns } from "../turns.ts";
import { DiffViewer, type ViewerKeybindings, type ViewerTui } from "../viewer.ts";

const theme: DiffTheme = {
	getColorMode: () => "truecolor",
	colors: {
		toolDiffAdded: { kind: "rgb", r: 0, g: 255, b: 0 },
		toolDiffRemoved: { kind: "rgb", r: 255, g: 0, b: 0 },
		toolPendingBg: { kind: "rgb", r: 40, g: 40, b: 40 },
		toolSuccessBg: { kind: "rgb", r: 30, g: 50, b: 30 },
		toolErrorBg: { kind: "rgb", r: 60, g: 30, b: 30 },
		toolTitle: { kind: "rgb", r: 240, g: 240, b: 240 },
		toolOutput: { kind: "rgb", r: 180, g: 180, b: 180 },
	},
	fg: (_color: string, text: string) => text,
	bold: (text: string) => `\x1b[1m${text}\x1b[22m`,
	style: (text: string) => text,
} as unknown as DiffTheme;

// ---------------------------------------------------------------- diff-format

const UNIFIED = [
	"diff --git a/src/app.ts b/src/app.ts",
	"index 1234567..89abcde 100644",
	"--- a/src/app.ts",
	"+++ b/src/app.ts",
	"@@ -1,4 +1,4 @@",
	" one",
	"-two",
	"+TWO",
	" three",
	"@@ -10,2 +10,3 @@",
	" ten",
	"+eleven",
	" twelve",
].join("\n");

test("unifiedToDisplay numbers rows and joins hunks with separators", () => {
	const display = unifiedToDisplay(UNIFIED);
	assert.deepEqual(display.split("\n"), [
		"  1 one",
		"- 2 two",
		"+ 2 TWO",
		"  3 three",
		"    ...",
		" 10 ten",
		"+11 eleven",
		" 12 twelve",
	]);
});

test("unifiedToDisplay skips headers and rename-only diffs", () => {
	assert.equal(unifiedToDisplay("diff --git a/x b/y\nsimilarity index 100%\nrename from x\nrename to y\n"), "");
	assert.equal(unifiedToDisplay(""), "");
});

test("parseDisplayLine recognizes separators and prefixes", () => {
	assert.equal(parseDisplayLine("  ...")?.separator, true);
	assert.equal(parseDisplayLine("+11 eleven")?.number, 11);
	assert.equal(parseDisplayLine("no match"), undefined);
});

test("foldDisplayLines collapses distant context and trims separators", () => {
	const lines = ["+  1 a", "  2 c", "  3 c", "  4 c", "  5 c", "  6 c", "-  7 d"];
	const folded = foldDisplayLines(lines, 2);
	// keep ±2 of changes: rows 0..2 and 4..6 stay, row 3 collapses (separator padded to the gutter width)
	assert.deepEqual(folded, ["+  1 a", "  2 c", "  3 c", "   ...", "  5 c", "  6 c", "-  7 d"]);
	assert.deepEqual(foldDisplayLines(["  1 a", "  2 b"], 2), []);
});

test("changesOnlyLines keeps only change rows", () => {
	const lines = unifiedToDisplay(UNIFIED).split("\n");
	assert.deepEqual(changesOnlyLines(lines), ["- 2 two", "+ 2 TWO", "+11 eleven"]);
});

test("plainDisplayLines and addedLineNumbers", () => {
	const lines = unifiedToDisplay(UNIFIED).split("\n");
	assert.deepEqual(plainDisplayLines(lines)[1], "two");
	assert.deepEqual([...addedLineNumbers(lines)].sort((a, b) => a - b), [2, 11]);
});

test("fullFileDisplay marks changed lines", () => {
	const display = fullFileDisplay("alpha\nbeta\ngamma\n", new Set([2]));
	assert.deepEqual(display?.split("\n"), [" 1 alpha", "+2 beta", " 3 gamma"]);
	assert.equal(fullFileDisplay(null, new Set()), null);
	assert.equal(fullFileDisplay("x\n".repeat(10), new Set(), 5), null);
});

// ----------------------------------------------------------------------- git

test("parseStatusZ handles plain, untracked and rename records", () => {
	// In -z format the rename destination comes first, the original follows in the next record.
	const output = ["M  src/a.txt", "?? new.txt", "R  dest.txt", "orig.txt", " M b.txt"].join("\0") + "\0";
	assert.deepEqual(parseStatusZ(output), [
		{ path: "src/a.txt", x: "M", y: " " },
		{ path: "new.txt", x: "?", y: "?" },
		{ path: "dest.txt", orig: "orig.txt", x: "R", y: " " },
		{ path: "b.txt", x: " ", y: "M" },
	]);
});

test("parseNumstat handles NUL-delimited plain, binary, rename and whitespace paths", () => {
	const output = [
		"12\t3\tsrc/a.txt",
		"-\t-\tbin.dat",
		"1\t2\t", "old-name", "new-name",
		"3\t4\t", "src/pi/file.ts", "src/px/file.ts",
		"5\t6\tline\nbreak.txt",
		"7\t8\ttab\tname.txt",
	].join("\0") + "\0";
	const map = parseNumstat(output);
	assert.deepEqual(map.get("src/a.txt"), { added: 12, removed: 3 });
	assert.deepEqual(map.get("bin.dat"), { added: undefined, removed: undefined });
	assert.deepEqual(map.get("new-name"), { added: 1, removed: 2 });
	assert.deepEqual(map.get("src/px/file.ts"), { added: 3, removed: 4 });
	assert.deepEqual(map.get("line\nbreak.txt"), { added: 5, removed: 6 });
	assert.deepEqual(map.get("tab\tname.txt"), { added: 7, removed: 8 });
});

test("parseLog splits unit-separated fields", () => {
	const commits = parseLog(["sha1\x1fsubject one\x1fauthor\x1f2026-01-01", "sha2\x1fsecond\x1fb\x1f2026-01-02"].join("\n"));
	assert.equal(commits.length, 2);
	assert.deepEqual(commits[0], { sha: "sha1", subject: "subject one", author: "author", date: "2026-01-01" });
	assert.equal(commits[1]!.subject, "second");
});

test("parseNameStatus handles NUL-delimited renames and whitespace paths", () => {
	const output = ["M", "src/a.txt", "A", "new.txt", "R100", "old.txt", "dest.txt", "M", "line\nbreak.txt", "M", "tab\tname.txt"].join("\0") + "\0";
	assert.deepEqual(parseNameStatus(output), [
		{ path: "src/a.txt", status: "M" },
		{ path: "new.txt", status: "A" },
		{ path: "dest.txt", orig: "old.txt", status: "R100" },
		{ path: "line\nbreak.txt", status: "M" },
		{ path: "tab\tname.txt", status: "M" },
	]);
});

// --------------------------------------------------------------------- turns

test("extractTurns groups edit and write results by user turn", () => {
	const entries = [
		{ type: "message", message: { role: "user", content: "fix the parser", timestamp: 1 } },
		{
			type: "message",
			message: { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "edit", arguments: { path: "src/p.ts" } }] },
		},
		{
			type: "message",
			message: { role: "toolResult", toolCallId: "c1", toolName: "edit", isError: false, details: { diff: "-  1 old\n+  1 new" } },
		},
		{ type: "message", message: { role: "user", content: "add a readme" } },
		{
			type: "message",
			message: {
				role: "assistant",
				content: [{ type: "toolCall", id: "c2", name: "write", arguments: { path: "README.md", content: "hello\n" } }],
			},
		},
		{ type: "message", message: { role: "toolResult", toolCallId: "c2", toolName: "write", isError: false, details: {} } },
		{ type: "message", message: { role: "user", content: "just chatting" } },
	];
	const turns = extractTurns(entries);
	assert.equal(turns.length, 2);
	assert.equal(turns[0]!.prompt, "fix the parser");
	assert.equal(turns[0]!.files[0]!.op, "edit");
	assert.equal(turns[0]!.files[0]!.display, "-  1 old\n+  1 new");
	assert.equal(turns[1]!.files[0]!.op, "write");
	assert.equal(turns[1]!.files[0]!.allAdditions, true);
	assert.match(turns[1]!.files[0]!.display!, /\+1 hello/);
});

test("extractTurns keeps tool results before the first user message", () => {
	const entries = [
		{
			type: "message",
			message: { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "edit", arguments: { path: "a.ts" } }] },
		},
		{ type: "message", message: { role: "toolResult", toolCallId: "c1", toolName: "edit", isError: false, details: { diff: "+  1 x" } } },
	];
	const turns = extractTurns(entries);
	assert.equal(turns.length, 1);
	assert.equal(turns[0]!.prompt, "(session start)");
});

// -------------------------------------------------------------------- viewer

const keybindings: ViewerKeybindings = { matches: () => false };
const ROWS = 30;

function makeViewer(overrides: Record<string, unknown> = {}) {
	let done = false;
	const tui: ViewerTui = { requestRender: () => {}, terminal: { rows: ROWS } };
	const viewer = new DiffViewer({
		tui,
		theme,
		keybindings,
		done: () => {
			done = true;
		},
		cwd: "/unused",
		repo: true,
		changes: [
			{ path: "src/a.txt", marker: "M", added: 2, removed: 1, display: "-  1 old\n+  1 new\n+  2 added" },
			{ path: "b.txt", marker: "?", added: 1, display: "+  1 fresh" },
		],
		turns: [],
		commits: [{ sha: "abcdef1234567", subject: "initial", author: "nobody", date: "2026-01-01" }],
		...overrides,
	});
	return { viewer, isDone: () => done };
}

const plain = (lines: string[]) => lines.map(stripTerminalSequences);

test("viewer list keeps stats in a compact column beside file names", () => {
	const { viewer } = makeViewer();
	const text = plain(viewer.render(80));
	const row = text.find((line) => line.includes("src/a.txt"))!;
	assert.match(row, /M src\/a\.txt {2,6}\+2 -1/, JSON.stringify(row));
	const other = text.find((line) => line.includes("b.txt"))!;
	// both rows' stats start at the same column (aligned after the longest label)
	const column = (line: string) => line.indexOf("+");
	assert.equal(column(other), column(row));
});

test("viewer list renders within height and marks the selection", () => {
	const { viewer } = makeViewer();
	const lines = viewer.render(80);
	assert.equal(lines.length, ROWS - 2);
	const text = plain(lines);
	assert.ok(text.some((line) => line.includes("All Changes · 2 files")));
	assert.ok(text.some((line) => line.includes("❯ M src/a.txt")));
	assert.ok(text.some((line) => line.includes("b.txt")));
	assert.ok(text.some((line) => line.includes("Tab view")));
});

test("viewer detail opens on enter, cursor marks lines and escape returns", async () => {
	const { viewer } = makeViewer();
	viewer.handleInput("\r");
	await tick();
	let text = plain(viewer.render(80));
	assert.ok(text.some((line) => line.includes("diff src/a.txt")));
	assert.ok(text.some((line) => line.startsWith("❯")));
	viewer.handleInput("\x1b");
	text = plain(viewer.render(80));
	assert.ok(text.some((line) => line.includes("All Changes")));
});

test("viewer n jumps to changed lines", async () => {
	const { viewer } = makeViewer();
	viewer.handleInput("\r");
	await tick();
	viewer.handleInput("n");
	const text = plain(viewer.render(80));
	const cursor = text.find((line) => line.startsWith("❯"));
	assert.ok(cursor !== undefined, JSON.stringify(text));
	assert.match(cursor, /\d[+-]/);
});

test("viewer switches root views with arrows and tabs", () => {
	const { viewer } = makeViewer();
	viewer.handleInput("\x1b[C");
	assert.ok(plain(viewer.render(80)).some((line) => line.includes("Per Turn")));
	viewer.handleInput("\t");
	let text = plain(viewer.render(80));
	assert.ok(text.some((line) => line.includes("Commit Tree")));
	assert.ok(text.some((line) => line.includes("abcdef1")));
	viewer.handleInput("\x1b[D");
	text = plain(viewer.render(80));
	assert.ok(text.some((line) => line.includes("Per Turn")));
});

test("viewer escape from the root list exits", () => {
	const { viewer, isDone } = makeViewer();
	viewer.handleInput("\x1b");
	assert.equal(isDone(), true);
});

test("viewer detail mirrors the tool layout and ctrl+o folds context", async () => {
	const display = ["  1 keep", "-  2 gone", "+  2 back", "  3 c1", "  4 c2", "  5 c3", "  6 c4", "  7 c5", "+  8 tail"].join("\n");
	const { viewer } = makeViewer({ changes: [{ path: "a.txt", marker: "M", display }] });
	viewer.handleInput("\r");
	await tick();
	let text = plain(viewer.render(80));
	// unfolded default: every context row is visible, like the edit/write tool output
	for (const context of ["keep", "c1", "c2", "c3", "c4", "c5"]) {
		assert.ok(text.some((line) => line.includes(context)), context);
	}
	assert.ok(text[1].trim().startsWith("+2"), JSON.stringify(text[1])); // summary line like the tool

	viewer.handleInput("\x0f"); // ctrl+o → fold
	text = plain(viewer.render(80));
	assert.ok(text.some((line) => line.includes("...")));
	assert.ok(!text.some((line) => line.includes("c3")));
	assert.ok(text.some((line) => line.includes("c2")));

	viewer.handleInput("f"); // changes only
	text = plain(viewer.render(80));
	for (const context of ["c1", "c2", "c3", "c4", "c5", "keep"]) {
		assert.ok(!text.some((line) => line.includes(context)), context);
	}
	assert.ok(text.some((line) => line.includes("gone")));
	assert.ok(text.some((line) => line.includes("back")));
	assert.ok(text.some((line) => line.includes("tail")));
});

test("viewer search jumps to matches in the detail view", async () => {
	const { viewer } = makeViewer();
	viewer.handleInput("\r");
	await tick();
	viewer.handleInput("/");
	viewer.handleInput("new");
	viewer.handleInput("\r");
	let text = plain(viewer.render(80));
	assert.ok(text.some((line) => line.includes("match")), JSON.stringify(text.at(-1)));
	let cursor = text.find((line) => line.startsWith("❯"));
	assert.ok(cursor !== undefined && cursor.includes("new"), cursor);
	viewer.handleInput("n");
	text = plain(viewer.render(80));
	cursor = text.find((line) => line.startsWith("❯"));
	assert.ok(cursor !== undefined && cursor.includes("new"), cursor);
	viewer.handleInput("\x1b");
	text = plain(viewer.render(80));
	assert.ok(text.some((line) => line.includes("diff src/a.txt")));
});

test("viewer left/right switches files in the detail view", async () => {
	const { viewer } = makeViewer();
	viewer.handleInput("\r");
	await tick();
	viewer.handleInput("\x1b[C");
	await tick();
	const text = plain(viewer.render(80));
	assert.ok(text.some((line) => line.includes("b.txt")));
	assert.ok(text.some((line) => line.includes("(2/2)")));
});

test("viewer d opens the diff directly and returns to the list with d", async () => {
	const { viewer } = makeViewer();
	viewer.handleInput("d");
	await tick();
	let text = plain(viewer.render(80));
	assert.ok(text.some((line) => line.includes("diff src/a.txt")));
	viewer.handleInput("d");
	text = plain(viewer.render(80));
	assert.ok(text.some((line) => line.includes("All Changes")));
});

test("viewer q returns from the detail view without exiting the viewer", async () => {
	const { viewer, isDone } = makeViewer();
	viewer.handleInput("\r");
	await tick();
	assert.ok(plain(viewer.render(80)).some((line) => line.includes("diff src/a.txt")));
	viewer.handleInput("q");
	assert.ok(plain(viewer.render(80)).some((line) => line.includes("All Changes")));
	assert.equal(isDone(), false);
});

test("viewer d on a turn opens its first file without the intermediate list", async () => {
	const { viewer } = makeViewer({
		turns: [
			{
				index: 0,
				prompt: "refactor",
				files: [
					{ path: "one.txt", op: "edit", display: "-  1 a\n+  1 b" },
					{ path: "two.txt", op: "write", display: "+  1 c" },
				],
			},
		],
	});
	viewer.handleInput("\t"); // Per Turn
	viewer.handleInput("d");
	await tick();
	const text = plain(viewer.render(80));
	assert.ok(text.some((line) => line.includes("edit one.txt")));
	assert.ok(text.some((line) => line.includes("(1/2)")));
});

test("viewer space and b page through lists and diffs", async () => {
	const changes = Array.from({ length: 40 }, (_, index) => ({
		path: `file${String(index).padStart(2, "0")}.txt`,
		marker: "M",
		added: 1,
		display: "+  1 x",
	}));
	const { viewer } = makeViewer({ changes });
	const page = 30 - 6; // rows - 2 (height) - 4 (list frame)
	viewer.handleInput(" "); // space
	let text = plain(viewer.render(80));
	assert.ok(text.some((line) => line.includes(`file${String(page).padStart(2, "0")}.txt`)), JSON.stringify(text.slice(0, 8)));
	viewer.handleInput("b");
	text = plain(viewer.render(80));
	assert.ok(text.some((line) => line.includes("file00.txt")));
});

test("viewer space pages the detail cursor", async () => {
	const display = Array.from({ length: 60 }, (_, index) => `  ${String(index + 1).padStart(2, "0")} line${index + 1}`).join("\n");
	const { viewer } = makeViewer({ changes: [{ path: "long.txt", marker: "M", display }] });
	viewer.handleInput("d");
	await tick();
	viewer.handleInput(" "); // space → cursor a page down
	const text = plain(viewer.render(80));
	const cursor = text.find((line) => line.includes("❯"));
	assert.ok(cursor !== undefined && Number.parseInt(cursor.trim().match(/\d+/)?.[0] ?? "0", 10) > 10, cursor);
});

async function tick(): Promise<void> {
	await new Promise((resolve) => setTimeout(resolve, 0));
}

test("viewer n moves the cursor off a context line to the next change", async () => {
	const { viewer } = makeViewer({
		changes: [{ path: "ctx.txt", marker: "M", display: "  1 context\n-  2 gone\n+  2 back" }],
	});
	viewer.handleInput("\r");
	await tick();
	viewer.handleInput("n");
	const text = plain(viewer.render(80));
	const cursor = text.find((line) => line.includes("❯"));
	assert.ok(cursor !== undefined && cursor.includes("2"), cursor);
	assert.ok(!cursor!.includes("context"), cursor);
});

test("viewer ignores a slow earlier file load after switching files", async () => {
	let releaseA: (() => void) | undefined;
	const { viewer } = makeViewer({
		changes: [
			{ path: "a-slow.txt", marker: "M", load: () => new Promise((r) => void (releaseA = () => r({ display: "-  1 SLOW-FILE-A" }))) },
			{ path: "b-fast.txt", marker: "M", load: () => Promise.resolve({ display: "-  1 FAST-FILE-B" }) },
		],
	});
	viewer.handleInput("\r");
	await tick();
	viewer.handleInput("\x1b[C");
	await tick();
	releaseA!();
	await tick();
	const text = plain(viewer.render(80));
	assert.ok(text.some((line) => line.includes("b-fast.txt")));
	assert.ok(text.some((line) => line.includes("FAST-FILE-B")));
	assert.ok(!text.some((line) => line.includes("SLOW-FILE-A")));
});

test("viewer shows the note for empty display diffs (binary, rename-only)", async () => {
	const { viewer } = makeViewer({
		changes: [{ path: "blob.bin", marker: "M", load: () => Promise.resolve({ display: "", note: "binary file" }) }],
	});
	viewer.handleInput("\r");
	await tick();
	const text = plain(viewer.render(80));
	assert.ok(text.some((line) => line.includes("binary file")), JSON.stringify(text.slice(0, 6)));
});

test("viewer list handles pageup and pagedown", () => {
	const changes = Array.from({ length: 40 }, (_, index) => ({
		path: `file${String(index).padStart(2, "0")}.txt`,
		marker: "M",
		added: 1,
		display: "+  1 x",
	}));
	const { viewer } = makeViewer({ changes });
	viewer.handleInput("G");
	let text = plain(viewer.render(80));
	assert.ok(text.some((line) => line.includes("❯ M file39.txt")));
	viewer.handleInput("\x1b[5~"); // PgUp
	text = plain(viewer.render(80));
	const selected = text.find((line) => line.includes("❯"))!;
	assert.ok(!selected.includes("file39"), selected);
	assert.ok(selected.includes("file"), selected);
});

test("git integration: subdir session, rename order and CJK paths against real git", async () => {
	const run = (cwd: string, script: string) =>
		execFileSync("bash", ["-c", script], { cwd, encoding: "utf8" });
	const root = mkdtempSync("/tmp/dv-git-test-");
	run(root, "git init -q . && printf 'one\\ntwo\\n' > a.txt && printf 'x' > old.bin && mkdir -p sub");
	run(root, "git -c user.name=t -c user.email=t@t add -A && git -c user.name=t -c user.email=t@t commit -qm initial");
	run(root, "printf 'one\\nTWO\\n' > a.txt && git mv a.txt renamed.txt && printf '文档\\n' > '文档.md' && git add '文档.md'");
	const rootDir = await repoRoot(`${root}/sub`);
	assert.equal(rootDir, root);
	const files = await workingTreeFiles(rootDir, true);
	const byPath = new Map(files.map((file) => [file.path, file]));
	assert.ok(byPath.has("renamed.txt"), [...byPath.keys()].join(","));
	assert.equal(byPath.get("renamed.txt")!.orig, "a.txt");
	assert.equal(byPath.get("renamed.txt")!.marker, "R");
	assert.ok(byPath.has("文档.md"), [...byPath.keys()].join(","));
	assert.equal(byPath.get("a.txt"), undefined);
	// details load from the root even though the "session" cwd is a subdirectory
	const renamed = await byPath.get("renamed.txt")!.load!();
	assert.match(renamed.display, /\+1 one|-2 two/);
	const cjk = await byPath.get("文档.md")!.load!();
	assert.match(cjk.display, /\+1 文档/);
	const commits = await commitLog(rootDir);
	assert.equal(commits.length, 1);
	const commitFilesList = await commitFiles(rootDir, commits[0]!.sha);
	assert.ok(commitFilesList.some((file) => file.path === "a.txt"));
	const { viewer } = makeViewer({ root: rootDir, changes: files, commits });
	viewer.handleInput("\t");
	viewer.handleInput("\t");
	viewer.handleInput("j");
	viewer.handleInput("\r");
	for (let attempt = 0; attempt < 10; attempt++) await tick();
	const screen = plain(viewer.render(80));
	assert.ok(screen.some((line) => line.includes(commits[0]!.sha.slice(0, 7))), JSON.stringify(screen.slice(0, 5)));
	assert.ok(screen.some((line) => line.includes("a.txt")));
	rmSync(root, { recursive: true, force: true });
});

test("git integration: whitespace paths survive working-tree and commit queries", async () => {
	const root = mkdtempSync("/tmp/dv-git-paths-test-");
	const paths = ["line\nbreak.txt", "tab\tname.txt"];
	try {
		execFileSync("git", ["init", "-q", "."], { cwd: root });
		for (const path of paths) writeFileSync(`${root}/${path}`, "one\ntwo\n");
		execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "add", "-A"], { cwd: root });
		execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "initial"], { cwd: root });
		for (const path of paths) writeFileSync(`${root}/${path}`, "one\nTWO\n");
		const working = new Map((await workingTreeFiles(root, true)).map((file) => [file.path, file]));
		for (const path of paths) {
			assert.equal(working.get(path)?.added, 1);
			assert.equal(working.get(path)?.removed, 1);
		}
		execFileSync("git", ["add", "-A"], { cwd: root });
		execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "second"], { cwd: root });
		const sha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
		const committed = new Map((await commitFiles(root, sha)).map((file) => [file.path, file]));
		for (const path of paths) {
			assert.equal(committed.get(path)?.added, 1);
			assert.equal(committed.get(path)?.removed, 1);
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("git integration: untracked binary and oversized files are not rendered as text", async () => {
	const root = mkdtempSync("/tmp/dv-git-files-test-");
	try {
		execFileSync("git", ["init", "-q", "."], { cwd: root });
		writeFileSync(`${root}/blob.bin`, Buffer.from([0, 1, 2, 3, 255]));
		writeFileSync(`${root}/large.txt`, Buffer.alloc(2 * 1024 * 1024 + 1, 97));
		const files = await workingTreeFiles(root, false);
		const byPath = new Map(files.map((file) => [file.path, file]));
		const binary = byPath.get("blob.bin")!;
		assert.equal(binary.added, undefined);
		const binaryDetail = await binary.load!();
		assert.equal(binaryDetail.display, "");
		assert.equal(binaryDetail.note, "binary file");
		assert.equal(await binaryDetail.content!(), null);
		const large = byPath.get("large.txt")!;
		assert.equal(large.added, undefined);
		const largeDetail = await large.load!();
		assert.equal(largeDetail.display, "");
		assert.equal(largeDetail.note, "file too large to preview (2 MiB limit)");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("git integration: text that merely mentions \"Binary files ... differ\" is not mistaken for a binary diff", async () => {
	const root = mkdtempSync("/tmp/dv-git-binary-test-");
	try {
		execFileSync("git", ["init", "-q", "."], { cwd: root });
		writeFileSync(`${root}/doc.md`, "# Notes\n");
		writeFileSync(`${root}/blob.bin`, Buffer.from([0, 1, 2, 0]));
		execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "add", "-A"], { cwd: root });
		execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "initial"], { cwd: root });
		const text = "# Notes\nBinary files a/doc.md and b/doc.md differ\nsee git docs\n";
		writeFileSync(`${root}/doc.md`, text);
		writeFileSync(`${root}/blob.bin`, Buffer.from([0, 9, 0]));
		const working = new Map((await workingTreeFiles(root, true)).map((file) => [file.path, file]));
		const doc = await working.get("doc.md")!.load!();
		assert.equal(doc.note, undefined);
		assert.match(doc.display, /Binary files a\/doc\.md and b\/doc\.md differ/);
		assert.equal(await doc.content!(), text);
		assert.equal((await working.get("blob.bin")!.load!()).note, "binary file");
		execFileSync("git", ["add", "-A"], { cwd: root });
		execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "second"], { cwd: root });
		const sha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
		const committed = new Map((await commitFiles(root, sha)).map((file) => [file.path, file]));
		const committedDoc = await committed.get("doc.md")!.load!();
		assert.equal(committedDoc.note, undefined);
		assert.match(committedDoc.display, /Binary files a\/doc\.md and b\/doc\.md differ/);
		assert.equal((await committed.get("blob.bin")!.load!()).note, "binary file");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("viewer invalidate rebuilds the cached summary", async () => {
	const { viewer } = makeViewer();
	viewer.handleInput("d");
	await tick();
	assert.ok(plain(viewer.render(80))[1].includes("+2"));
	viewer.invalidate();
	assert.ok(plain(viewer.render(80))[1].includes("+2"));
});

test("viewer F twice renders the full file with change markers", async () => {
	const { viewer } = makeViewer({
		changes: [
			{
				path: "full.txt",
				marker: "M",
				load: () =>
					Promise.resolve({
						display: "-  2 old\n+  2 new",
						content: async () => "first\nnew\nthird\n",
					}),
			},
		],
	});
	viewer.handleInput("d");
	await tick();
	viewer.handleInput("f");
	viewer.handleInput("f");
	await tick();
	const text = plain(viewer.render(80));
	assert.ok(text.some((line) => line.includes("full file")));
	assert.ok(text.some((line) => line.includes("first")));
	assert.ok(text.some((line) => line.includes("third")));
	assert.ok(text.some((line) => line.includes("2+") && line.includes("new")));
});

test("full-file size predicate agrees with fullFileDisplay at the boundary", () => {
	const content = Array.from({ length: 20001 }, (_, index) => `line ${index + 1}`).join("\n");
	assert.equal(fullFileDisplay(content, new Set()), null);
	assert.equal(tooLargeForFullView(content), true);
});
