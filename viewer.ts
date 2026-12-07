import { resolve } from "node:path";
import type { Component } from "@earendil-works/pi-tui";
import { matchesKey, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import {
	addedLineNumbers,
	changedLineIndices,
	changesOnlyLines,
	foldDisplayLines,
	fullFileDisplay,
	plainDisplayLines,
	tooLargeForFullView,
} from "./diff-format.ts";
import type { CommitEntry, FileDetail, ViewerFile } from "./git.ts";
import { commitFiles, readFileMaybe } from "./git.ts";
import { colorDiffRows, diffSummary, type DiffTheme, toolHeader } from "./render.ts";
import { highlighterFor, isSyntaxHighlighterReady } from "./syntax.ts";
import type { TurnData } from "./turns.ts";

/**
 * The interactive `/diff` viewer: All Changes / Per Turn / Commit Tree lists with a full-detail
 * view (cursor, change jumps, search, changes-only/full-file modes, context folding). Hosted via
 * `ctx.ui.custom()`, so it owns keyboard input until `done()` fires.
 */

export interface ViewerTui {
	requestRender(): void;
	terminal: { rows: number };
}

export interface ViewerKeybindings {
	matches(data: string, id: string): boolean;
}

export interface DiffViewerOptions {
	tui: ViewerTui;
	theme: DiffTheme;
	keybindings: ViewerKeybindings;
	done: () => void;
	cwd: string;
	/** Repository root for git pathspecs; falls back to `cwd` (tests, preview). */
	root?: string;
	repo: boolean;
	changes: ViewerFile[];
	turns: TurnData[];
	commits: CommitEntry[];
}

type RootView = "changes" | "turns" | "commits";
type DetailMode = "diff" | "changes" | "full";

type Row =
	| { kind: "file"; file: ViewerFile }
	| { kind: "turn"; turn: TurnData }
	| { kind: "commit"; commit: CommitEntry | null };

interface ListScreen {
	title: string;
	/** Message shown when `rows` is empty; the screen knows its own view, not the reverse. */
	empty: string;
	rows: Row[];
	selected: number;
	scroll: number;
	/** Row measurements cached after the first render; `rows` never mutate. */
	measurements?: { maxLabel: number; maxRight: number };
}

interface DetailLayout {
	key: string;
	/** Flattened wrapped rows; `line` indexes `DetailState.lines`. */
	flat: Array<{ line: number; text: string }>;
}

interface DetailState {
	files: ViewerFile[];
	index: number;
	loading: boolean;
	error?: string;
	resolved?: FileDetail;
	contentCache?: string | null;
	mode: DetailMode;
	fold: boolean;
	lines?: string[];
	/** Bumped whenever `lines` is rebuilt so the width-keyed caches below can detect it. */
	linesVersion: number;
	/** `+N -N` header summary, derived in rebuildLines (theme colors baked in). */
	summary?: string;
	/** Changed-line indices, keyed by `linesVersion` for repeated n/p jumps. */
	changedFor?: { version: number; indices: number[] };
	/** Search matches, keyed by `linesVersion` and query for repeated n/p jumps. */
	matchesFor?: { version: number; query: string; indices: number[] };
	cursor: number;
	scroll: number;
	search: string | null;
	layout?: DetailLayout;
}

const ROOT_ORDER: RootView[] = ["changes", "turns", "commits"];
const CURSOR = "❯ ";
const MATCH_MARKER = "▌";

function firstLine<T>(items: T[], predicate: (item: T, index: number) => boolean, from: number): number {
	for (let offset = 1; offset <= items.length; offset++) {
		const index = (from + offset) % items.length;
		if (predicate(items[index]!, index)) return index;
	}
	return -1;
}

/** First match strictly after `from`, wrapping to the first match; 0 when there are none. */
function firstMatchFrom(matches: number[], from: number): number {
	if (matches.length === 0) return 0;
	return matches.find((index) => index > from) ?? matches[0]!;
}

export class DiffViewer implements Component {
	/** PgUp/PgDn and viewport keys go to this component instead of scrolling the transcript. */
	capturesViewportInput = true;

	private readonly options: DiffViewerOptions;
	private readonly stack: ListScreen[] = [];
	private rootView: RootView = "changes";
	private detail: DetailState | null = null;
	private searchInput: string | null = null;
	private status: { text: string; tone: "info" | "error" } | null = null;
	private searchGeneration = 0;
	private version = 0;
	private cachedWidth?: number;
	private cachedHeight?: number;
	private cachedVersion = -1;
	private cachedLines?: string[];
	private readonly resolutions = new WeakMap<ViewerFile, Promise<FileDetail>>();
	/** Commit file lists keyed by sha; a commit's tree is immutable. */
	private readonly commitCache = new Map<string, Promise<ViewerFile[]>>();

	constructor(options: DiffViewerOptions) {
		this.options = options;
		this.stack.push(this.screenFor("changes"));
	}

	// ---------------------------------------------------------------- rendering

	render(width: number): string[] {
		const height = Math.max(12, this.options.tui.terminal.rows - 2);
		if (
			this.cachedLines &&
			this.cachedWidth === width &&
			this.cachedHeight === this.options.tui.terminal.rows &&
			this.cachedVersion === this.version
		) {
			return this.cachedLines;
		}
		const lines = this.detail
			? this.renderDetail(this.detail, width, height)
			: this.renderList(this.stack[this.stack.length - 1]!, width, height);
		while (lines.length < height) lines.push("");
		const clipped = lines.slice(0, height).map((line) => truncateToWidth(line, width));
		if (!this.detail || !this.detail.lines || isSyntaxHighlighterReady()) {
			this.cachedWidth = width;
			this.cachedHeight = this.options.tui.terminal.rows;
			this.cachedVersion = this.version;
			this.cachedLines = clipped;
		}
		return clipped;
	}

	invalidate(): void {
		this.cachedWidth = undefined;
		this.cachedLines = undefined;
		// Mutate in place: async completions compare state identity, and a spread copy would strand them.
		// Rebuild so the cached summary is recolored with the new theme as well.
		if (this.detail) this.rebuildLines(this.detail);
	}

	private rule(width: number): string {
		return this.fg("borderMuted", "─".repeat(Math.max(0, width)));
	}

	private fg(color: string, text: string): string {
		return this.options.theme.fg(color, text);
	}

	private renderList(screen: ListScreen, width: number, height: number): string[] {
		const title = this.fg("toolTitle", this.options.theme.bold(screen.title));
		const warning = this.options.repo ? "" : `  ${this.fg("error", "not a git repository")}`;
		const bodyHeight = Math.max(6, height - 4);
		screen.scroll = clampScroll(screen.scroll, screen.selected, screen.rows.length, bodyHeight);
		const statsColumn = this.statsColumn(screen, width);
		const body: string[] = [];
		if (screen.rows.length === 0) {
			body.push(this.fg("muted", screen.empty));
		} else {
			for (let index = screen.scroll; index < Math.min(screen.rows.length, screen.scroll + bodyHeight); index++) {
				body.push(this.renderRow(screen.rows[index]!, index === screen.selected, width, statsColumn));
			}
		}
		// The render boundary in `render()` truncates every line to `width`.
		return [`${title}${warning}`, this.rule(width), ...body, this.rule(width), this.footerLine()];
	}

	/** Label and trailing info of one list row, shared by rendering and column measurement. */
	private rowParts(row: Row): { label: string; right: string } {
		if (row.kind === "file") {
			const marker = row.file.marker ?? "M";
			const color = marker === "A" || marker === "?" ? "toolDiffAdded" : marker === "D" ? "toolDiffRemoved" : "toolTitle";
			const stats: string[] = [];
			if (row.file.op) stats.push(this.fg("dim", row.file.op));
			if (row.file.added) stats.push(this.fg("toolDiffAdded", `+${row.file.added}`));
			if (row.file.removed) stats.push(this.fg("toolDiffRemoved", `-${row.file.removed}`));
			const path = row.file.orig ? `${row.file.orig} → ${row.file.path}` : row.file.path;
			return { label: `${this.fg(color, marker)} ${path}`, right: stats.join(" ") };
		}
		if (row.kind === "turn") {
			return {
				label: `${this.fg("accent", `#${row.turn.index + 1}`)} ${row.turn.prompt}`,
				right: this.fg("dim", `${row.turn.files.length} file${row.turn.files.length === 1 ? "" : "s"}`),
			};
		}
		if (row.commit === null) return { label: this.fg("accent", "● working copy (uncommitted changes)"), right: "" };
		return {
			label: `${this.fg("dim", row.commit.sha.slice(0, 7))} ${row.commit.subject}`,
			right: this.fg("dim", `${row.commit.author} ${row.commit.date}`),
		};
	}

	/** Row metrics cached on the screen; `rows` are built once and never mutated. */
	private measureRows(screen: ListScreen): { maxLabel: number; maxRight: number } {
		return (screen.measurements ??= {
			maxLabel: Math.max(0, ...screen.rows.map((row) => visibleWidth(this.rowParts(row).label))),
			maxRight: Math.max(0, ...screen.rows.map((row) => visibleWidth(this.rowParts(row).right))),
		});
	}

	/** Column where the trailing info starts: two past the longest label, clamped to the viewport. */
	private statsColumn(screen: ListScreen, width: number): number {
		const { maxLabel, maxRight } = this.measureRows(screen);
		const room = width - visibleWidth(CURSOR) - maxRight - 1;
		return Math.min(maxLabel + 2, Math.max(room, 0));
	}

	private renderRow(row: Row, selected: boolean, width: number, statsColumn: number): string {
		const prefix = selected ? this.fg("accent", CURSOR) : "  ";
		const { label, right } = this.rowParts(row);
		if (!right) return `${prefix}${label}`;
		// Trailing info sits in a compact column beside the labels (tig-style), not at the screen edge;
		// an extra-long label simply trails its info two spaces further right. The caller truncates.
		const pad = Math.max(2, statsColumn - visibleWidth(label));
		return `${prefix}${label}${" ".repeat(pad)}${right}`;
	}

	private renderDetail(state: DetailState, width: number, height: number): string[] {
		const file = state.files[state.index]!;
		// Same framing as the edit/write tool renderer: header, `+N -N` summary, rules, outputPad margin.
		const { margin, contentWidth } = detailMetrics(width);
		const verb = file.op ?? "diff";
		const left = `${margin}${toolHeader(verb, { path: file.path }, this.options.theme)}`;
		const flags =
			state.mode === "changes" ? "changes only" : state.mode === "full" ? "full file" : state.fold ? "folded" : "";
		const info = this.fg("dim", [flags, `(${state.index + 1}/${state.files.length})`].filter(Boolean).join(" · "));
		const header = `${left}${" ".repeat(Math.max(1, width - visibleWidth(left) - visibleWidth(info)))}${info}`;
		const summary = `${margin}${state.summary ?? ""}`;
		const rule = `${margin}${this.fg("borderMuted", "─".repeat(contentWidth))}`;

		const bodyHeight = Math.max(6, height - 5);
		let body: string[];
		if (state.error) {
			body = [`${margin}${this.fg("error", state.error)}`];
		} else if (!state.lines) {
			body = [`${margin}${this.fg("muted", state.loading ? "loading diff…" : "no diff")}`];
		} else if (state.lines.length === 0) {
			body = [`${margin}${this.fg("muted", state.resolved?.note ?? "no textual changes")}`];
		} else {
			const layout = this.layoutFor(state, width);
			state.scroll = clampScroll(state.scroll, cursorRow(layout, state.cursor), layout.flat.length, bodyHeight);
			const cursorMarker = this.fg("accent", "❯");
			body = [];
			for (let index = state.scroll; index < Math.min(layout.flat.length, state.scroll + bodyHeight); index++) {
				const entry = layout.flat[index]!;
				const isFirst = index === 0 || layout.flat[index - 1]!.line !== entry.line;
				// The cursor marker rides in the same one-column margin the tool renderer reserves.
				body.push(`${entry.line === state.cursor && isFirst ? cursorMarker : margin}${entry.text}`);
			}
		}
		return [header, summary, rule, ...body, rule, this.footerLine()];
	}

	private footerLine(): string {
		if (this.searchInput !== null) {
			const input = `${this.fg("accent", `/${this.searchInput}`)}${MATCH_MARKER}`;
			return `${input}${this.fg("dim", "  enter search · esc cancel")}`;
		}
		// A transient status replaces the hints rather than being truncated off the end of them.
		if (this.status) {
			return this.fg(this.status.tone === "error" ? "error" : "muted", this.status.text);
		}
		const hints = this.detail
			? "↑/↓ move · n/p change · ←/→ file · d/q back to list · F mode · ctrl+o fold · space/b page · / search · Esc back"
			: this.stack.length > 1
				? "↑/↓ move · d/Enter open · space/b page · / search · Esc back"
				: "↑/↓ move · d/Enter diff · ←/→/Tab view · space/b page · / search · Esc exit";
		return this.fg("muted", hints);
	}

	/** Width-dependent wrapped rows, cached per detail state and layout inputs. */
	private layoutFor(state: DetailState, width: number): DetailLayout {
		const key = `${width}:${state.linesVersion}`;
		if (state.layout?.key === key) return state.layout;
		const { contentWidth: inner } = detailMetrics(width);
		const file = state.files[state.index]!;
		const highlight = highlighterFor(file.path, this.options.theme);
		const ready = !highlight || isSyntaxHighlighterReady();
		const rows = colorDiffRows(
			state.lines!.join("\n"),
			this.options.theme,
			inner,
			ready ? highlight : undefined,
			state.resolved?.allAdditions,
		);
		const flat: Array<{ line: number; text: string }> = [];
		rows.forEach((wrapped, line) => {
			for (const text of wrapped) flat.push({ line, text });
		});
		const layout = { key, flat };
		if (ready) state.layout = layout;
		return layout;
	}

	// ------------------------------------------------------------------ input

	handleInput(data: string): void {
		this.searchGeneration++;
		if (this.searchInput !== null) {
			this.handleSearchInput(data);
			return;
		}
		this.status = null;
		if (this.detail) this.handleDetailInput(data);
		else this.handleListInput(data);
	}

	private handleSearchInput(data: string): void {
		if (matchesKey(data, "escape")) {
			this.searchInput = null;
		} else if (matchesKey(data, "enter")) {
			const query = this.searchInput!;
			this.searchInput = null;
			if (query) this.runSearch(query);
		} else if (matchesKey(data, "backspace")) {
			this.searchInput = this.searchInput!.slice(0, -1);
		} else if (!/[\x00-\x1f\x7f]/.test(data)) {
			this.searchInput += data;
		} else {
			return;
		}
		this.changed();
	}

	private runSearch(query: string): void {
		if (this.detail) {
			const state = this.detail;
			state.search = query;
			const matches = this.matchIndices(state, query);
			state.cursor = firstMatchFrom(matches, state.cursor);
			this.status = { text: matches.length > 0 ? `${matches.length} matches` : "no matches" };
			this.changed();
			return;
		}
		const screen = this.stack[this.stack.length - 1]!;
		const files = this.filesOf(screen);
		if (files.length > 0) {
			void this.searchFileList(files, query);
		} else {
			this.searchTitles(screen, query);
		}
	}

	private async searchFileList(files: ViewerFile[], query: string): Promise<void> {
		const generation = this.searchGeneration;
		const needle = query.toLowerCase();
		this.status = { text: "searching…" };
		this.changed();
		for (const [index, file] of files.entries()) {
			const detail = await this.resolveFile(file).catch(() => null);
			if (generation !== this.searchGeneration) return;
			if (!detail) continue;
			const hit = plainDisplayLines(detail.display.split("\n")).some((text) => text.toLowerCase().includes(needle));
			if (hit) {
				this.openDetail(files, index, query);
				return;
			}
		}
		this.status = { text: `no match in ${files.length} files` };
		this.changed();
	}

	private searchTitles(screen: ListScreen, query: string): void {
		const needle = query.toLowerCase();
		const matches = screen.rows
			.map((row, index) => ({ row, index }))
			.filter(({ row }) => titleOf(row).toLowerCase().includes(needle));
		if (matches.length === 0) {
			this.status = { text: "no matches" };
		} else {
			screen.selected = matches[0]!.index;
			this.status = { text: `${matches.length} matches` };
		}
		this.changed();
	}

	private handleListInput(data: string): void {
		const screen = this.stack[this.stack.length - 1]!;
		const move = (delta: number) => {
			if (screen.rows.length === 0) return;
			screen.selected = (screen.selected + delta + screen.rows.length) % screen.rows.length;
		};
		const movement = decodeMovement(data, this.options.tui.terminal.rows);
		if (movement !== undefined) {
			if (movement === "top") screen.selected = 0;
			else if (movement === "bottom") screen.selected = Math.max(0, screen.rows.length - 1);
			else move(movement);
		} else if (matchesKey(data, "enter")) void this.activate(screen);
		else if (data === "d" || data === "D") this.showDiff(screen);
		else if (matchesKey(data, "left") || matchesKey(data, "shift+tab")) this.switchRoot(-1);
		else if (matchesKey(data, "right") || matchesKey(data, "tab")) this.switchRoot(1);
		else if (data === "/") this.searchInput = "";
		else if (matchesKey(data, "escape") || data === "q" || data === "Q") {
			if (this.stack.length > 1) this.stack.pop();
			else this.options.done();
		}
		else return;
		this.changed();
	}

	/** tig-style `d`: jump straight into the diff of the selection, skipping intermediate lists. */
	private showDiff(screen: ListScreen): void {
		const row = screen.rows[screen.selected];
		if (!row) return;
		if (row.kind === "file") {
			this.openDetail(this.filesOf(screen), screen.selected);
			return;
		}
		if (row.kind === "turn") {
			this.openDetail(row.turn.files, 0);
			return;
		}
		if (row.commit === null) {
			if (this.options.changes.length === 0) {
				this.status = { text: "no uncommitted changes" };
				return;
			}
			this.openDetail(this.options.changes, 0);
			return;
		}
		const { sha } = row.commit;
		this.loadCommitFiles(sha, (files) => {
			if (files.length === 0) {
				this.status = { text: "no textual changes" };
				this.changed();
				return;
			}
			this.status = null;
			this.openDetail(files, 0);
		});
	}

	/** Loads a commit's files once per sha (memoized), with the shared status/staleness plumbing. */
	private loadCommitFiles(sha: string, use: (files: ViewerFile[]) => void): void {
		const generation = this.searchGeneration;
		this.status = { text: `loading ${sha.slice(0, 7)}…` };
		let files = this.commitCache.get(sha);
		if (!files) this.commitCache.set(sha, (files = commitFiles(this.options.root ?? this.options.cwd, sha)));
		files.then((loaded) => {
			if (generation !== this.searchGeneration) return; // navigation invalidates this activation
			use(loaded);
		}).catch((error) => {
			this.commitCache.delete(sha); // a later activation may succeed where this one failed
			if (generation !== this.searchGeneration) return;
			this.status = { text: `git error: ${errorMessage(error)}`, tone: "error" };
			this.changed();
		});
	}

	private switchRoot(direction: number): void {
		const next = ROOT_ORDER[(ROOT_ORDER.indexOf(this.rootView) + direction + ROOT_ORDER.length) % ROOT_ORDER.length]!;
		this.rootView = next;
		this.detail = null;
		this.stack.length = 0;
		this.stack.push(this.screenFor(next));
	}

	private activate(screen: ListScreen): void {
		const row = screen.rows[screen.selected];
		if (!row) return;
		if (row.kind === "file") {
			this.openDetail(this.filesOf(screen), screen.selected);
			return;
		}
		if (row.kind === "turn") {
			this.stack.push({
				title: `Turn #${row.turn.index + 1} · ${row.turn.prompt}`,
				empty: "No changes in this turn",
				rows: this.fileRows(row.turn.files),
				selected: 0,
				scroll: 0,
			});
			return;
		}
		if (row.commit === null) {
			this.stack.push({
				title: "Working Copy",
				empty: this.options.repo ? "No uncommitted changes" : "Not a git repository",
				rows: this.fileRows(this.options.changes),
				selected: 0,
				scroll: 0,
			});
			return;
		}
		const { sha, subject } = row.commit;
		this.loadCommitFiles(sha, (files) => {
			this.stack.push({
				title: `${sha.slice(0, 7)} · ${subject}`,
				empty: "No textual changes in this commit",
				rows: this.fileRows(files),
				selected: 0,
				scroll: 0,
			});
			this.status = null;
			this.changed();
		});
	}

	private handleDetailInput(data: string): void {
		const state = this.detail;
		if (!state) return;
		const lineCount = state.lines?.length ?? 0;
		const move = (delta: number) => {
			if (lineCount === 0) return;
			state.cursor = Math.max(0, Math.min(lineCount - 1, state.cursor + delta));
		};
		const movement = decodeMovement(data, this.options.tui.terminal.rows);
		if (movement !== undefined) {
			if (movement === "top") state.cursor = 0;
			else if (movement === "bottom") state.cursor = Math.max(0, lineCount - 1);
			else move(movement);
		} else if (data === "n" || data === "N") this.jump(state, 1);
		else if (data === "p" || data === "P") this.jump(state, -1);
		else if (data === "d" || data === "D" || data === "q" || data === "Q") this.detail = null; // quick peek: d/q out
		else if (matchesKey(data, "left")) this.switchFile(state, -1);
		else if (matchesKey(data, "right")) this.switchFile(state, 1);
		else if (data === "f" || data === "F") this.cycleMode(state);
		else if (this.isFoldKey(data)) {
			if (state.mode === "diff") {
				state.fold = !state.fold;
				this.rebuildLines(state);
				state.cursor = Math.min(state.cursor, Math.max(0, (state.lines?.length ?? 1) - 1));
			} else this.status = { text: "folding applies to the diff view" };
		} else if (data === "/") {
			this.searchInput = "";
		} else if (matchesKey(data, "escape")) {
			if (state.search) state.search = null;
			else this.detail = null;
		} else return;
		this.changed();
	}

	private isFoldKey(data: string): boolean {
		if (this.options.keybindings.matches(data, "app.tools.expand")) return true;
		try {
			return matchesKey(data, "ctrl+o");
		} catch {
			return data === "\x0f";
		}
	}

	private jump(state: DetailState, direction: number): void {
		if (!state.lines) return;
		if (state.search) {
			const matches = this.matchIndices(state, state.search);
			if (matches.length === 0) return;
			const position = matches.indexOf(state.cursor);
			if (position >= 0) {
				state.cursor = matches[(position + direction + matches.length) % matches.length]!;
				return;
			}
			state.cursor = direction > 0 ? matches[0]! : matches.at(-1)!;
			return;
		}
		// Cached per linesVersion: repeated n/p must not re-parse the whole diff each press.
		if (state.changedFor?.version !== state.linesVersion) {
			state.changedFor = { version: state.linesVersion, indices: changedLineIndices(state.lines) };
		}
		const changed = new Set(state.changedFor.indices);
		if (changed.size === 0) return;
		if (direction > 0) {
			const next = firstLine(state.lines, (_line, index) => changed.has(index), state.cursor);
			if (next >= 0) state.cursor = next;
		} else {
			let previous = -1;
			for (const index of changed) if (index < state.cursor) previous = index;
			if (previous >= 0) state.cursor = previous;
			else {
				// A spread (`Math.max(...changed)`) overflows the stack on huge diffs; a loop does not.
				let maximum = 0;
				for (const index of changed) maximum = Math.max(maximum, index);
				state.cursor = maximum;
			}
		}
	}

	private switchFile(state: DetailState, direction: number): void {
		if (state.files.length < 2) {
			this.status = { text: "single file" };
			return;
		}
		// Replacing the state (not mutating it) is what makes pending loads stale; `fold` carries over.
		const index = (state.index + direction + state.files.length) % state.files.length;
		this.openDetail(state.files, index, undefined, state.fold);
	}

	private cycleMode(state: DetailState): void {
		const modes: DetailMode[] = ["diff", "changes", "full"];
		state.mode = modes[(modes.indexOf(state.mode) + 1) % modes.length]!;
		if (state.mode === "full") {
			if (state.resolved?.allAdditions) {
				state.mode = "diff";
				this.status = { text: "entire file is new — nothing else to show" };
			} else if (state.contentCache === undefined) {
				if (typeof state.resolved?.content !== "function") {
					state.mode = "diff";
					this.status = { text: "full view unavailable" };
				} else {
					state.loading = true;
					void state.resolved
						.content()
						.then((content) => {
							if (this.detail !== state) return;
							state.contentCache = content;
							state.loading = false;
							if (content === null) {
								state.mode = "diff";
								this.status = { text: "no complete new side to show (deleted, binary, or too large)" };
							} else if (tooLargeForFullView(content)) {
								state.mode = "diff";
								this.status = { text: "file too large for the full-file view" };
							} else state.cursor = 0;
							this.rebuildLines(state);
							this.changed();
						})
						.catch((error) => {
							if (this.detail !== state) return;
							state.loading = false;
							state.mode = "diff";
							this.status = { text: errorMessage(error), tone: "error" };
							this.changed();
						});
					return;
				}
			} else if (state.contentCache === null) {
				state.mode = "diff";
				this.status = { text: "no complete new side to show (deleted, binary, or too large)" };
			}
		}
		this.rebuildLines(state);
		state.cursor = 0;
	}

	// ----------------------------------------------------------------- detail

	private openDetail(files: ViewerFile[], index: number, searchQuery?: string, fold = false): void {
		const state: DetailState = {
			files,
			index,
			loading: true,
			mode: "diff",
			// Unfolded by default so the detail view mirrors the edit/write tool output; ctrl+o folds.
			fold,
			linesVersion: 0,
			cursor: 0,
			scroll: 0,
			search: searchQuery ?? null,
		};
		this.detail = state;
		this.loadDetail(state);
		this.changed();
	}

	private loadDetail(state: DetailState): void {
		state.loading = true;
		state.error = undefined;
		state.resolved = undefined;
		state.lines = undefined;
		state.contentCache = undefined;
		state.scroll = 0;
		const file = state.files[state.index]!;
		void this.resolveFile(file)
			.then((detail) => {
				// A replaced state (switchFile/openDetail) is what makes this load stale.
				if (this.detail !== state) return;
				state.resolved = detail;
				state.loading = false;
				this.rebuildLines(state);
				state.cursor = 0;
				if (state.search) state.cursor = Math.max(0, this.firstMatch(state, state.search, -1));
				this.changed();
			})
			.catch((error) => {
				if (this.detail !== state) return;
				state.loading = false;
				state.error = `failed to load diff: ${errorMessage(error)}`;
				this.changed();
			});
	}

	/** Applies the current mode/fold transform to the resolved display diff. */
	private rebuildLines(state: DetailState): void {
		const resolved = state.resolved;
		if (!resolved) {
			state.lines = undefined;
			return;
		}
		const all = resolved.display ? resolved.display.split("\n") : [];
		if (state.mode === "changes") state.lines = changesOnlyLines(all);
		else if (state.mode === "full") {
			if (state.contentCache === undefined || state.contentCache === null) {
				state.lines = [];
			} else {
				const changed = addedLineNumbers(all);
				const full = fullFileDisplay(state.contentCache, changed);
				state.lines = full === null ? [] : full.split("\n");
			}
		} else state.lines = state.fold ? foldDisplayLines(all, 2) : all;
		// `linesVersion` alone invalidates the layout/changed/matches caches (the key contains it).
		state.summary = state.lines ? diffSummary(state.lines.join("\n"), this.options.theme) : undefined;
		state.linesVersion++;
	}

	private matchIndices(state: DetailState, query: string): number[] {
		if (!state.lines) return [];
		// Cached per lines/query: repeated n/p jumps must not re-extract plain text each press.
		const cached = state.matchesFor;
		if (cached && cached.version === state.linesVersion && cached.query === query) return cached.indices;
		const needle = query.toLowerCase();
		const indices = plainDisplayLines(state.lines)
			.map((text, index) => (text.toLowerCase().includes(needle) ? index : -1))
			.filter((index) => index >= 0);
		state.matchesFor = { version: state.linesVersion, query, indices };
		return indices;
	}

	private firstMatch(state: DetailState, query: string, from: number): number {
		return firstMatchFrom(this.matchIndices(state, query), from);
	}

	private async resolveFile(file: ViewerFile): Promise<FileDetail> {
		let resolution = this.resolutions.get(file);
		if (!resolution) {
			resolution = file.load
				? file.load()
				: Promise.resolve({
						display: file.display ?? "",
						allAdditions: file.allAdditions,
						note: file.note,
						content: async () => readFileMaybe(resolve(this.options.cwd, file.path), Number.POSITIVE_INFINITY),
					});
			this.resolutions.set(file, resolution);
		}
		return resolution;
	}

	// ------------------------------------------------------------------ lists

	private fileRows(files: ViewerFile[]): Row[] {
		return files.map((file) => ({ kind: "file", file }) as Row);
	}

	private filesOf(screen: ListScreen): ViewerFile[] {
		return screen.rows.flatMap((row) => (row.kind === "file" ? [row.file] : []));
	}

	private screenFor(view: RootView): ListScreen {
		if (view === "turns") {
			return {
				title: `Per Turn · ${this.options.turns.length} turn${this.options.turns.length === 1 ? "" : "s"}`,
				empty: "No edit/write changes in this session",
				rows: this.options.turns.map((turn) => ({ kind: "turn", turn }) as Row),
				selected: 0,
				scroll: 0,
			};
		}
		if (view === "commits") {
			const rows: Row[] = [{ kind: "commit", commit: null }];
			for (const commit of this.options.commits) rows.push({ kind: "commit", commit });
			return {
				title: "Commit Tree",
				empty: this.options.repo ? "No commits" : "Not a git repository — no commit history",
				rows,
				selected: 0,
				scroll: 0,
			};
		}
		return {
			title: `All Changes · ${this.options.changes.length} file${this.options.changes.length === 1 ? "" : "s"}`,
			empty: this.options.repo ? "No uncommitted changes" : "Not a git repository — no workspace changes",
			rows: this.fileRows(this.options.changes),
			selected: 0,
			scroll: 0,
		};
	}

	private changed(): void {
		this.version++;
		this.options.tui.requestRender();
	}
}

// --------------------------------------------------------------------- helpers

/** The tool renderer's outputPad clamp: one margin column, rows exactly as wide as tool rows. */
function detailMetrics(width: number): { margin: string; contentWidth: number } {
	const paddingX = Math.min(1, Math.max(0, Math.floor((width - 1) / 2)));
	return { margin: " ".repeat(paddingX), contentWidth: Math.max(1, width - paddingX * 2) };
}

/** Shared vim/tig movement vocabulary for list and detail views. */
function decodeMovement(data: string, rows: number): number | "top" | "bottom" | undefined {
	const page = Math.max(6, rows - 6);
	const halfPage = Math.max(3, Math.floor(page / 2));
	if (matchesKey(data, "up") || data === "k") return -1;
	if (matchesKey(data, "down") || data === "j") return 1;
	if (data === "g") return "top";
	if (data === "G") return "bottom";
	if (matchesKey(data, "space") || matchesKey(data, "ctrl+f")) return page;
	if (data === "b" || data === "B" || matchesKey(data, "ctrl+b")) return -page;
	if (matchesKey(data, "pageup") || matchesKey(data, "ctrl+u")) return -halfPage;
	if (matchesKey(data, "pagedown") || matchesKey(data, "ctrl+d")) return halfPage;
	return undefined;
}

function clampScroll(scroll: number, cursorRow: number, total: number, bodyHeight: number): number {
	if (total <= bodyHeight) return 0;
	let next = scroll;
	if (cursorRow < next) next = cursorRow;
	if (cursorRow >= next + bodyHeight) next = cursorRow - bodyHeight + 1;
	return Math.max(0, Math.min(next, total - bodyHeight));
}

function cursorRow(layout: DetailLayout, cursor: number): number {
	const index = layout.flat.findIndex((entry) => entry.line === cursor);
	return index < 0 ? 0 : index;
}

function titleOf(row: Row): string {
	if (row.kind === "file") return row.file.path;
	if (row.kind === "turn") return row.turn.prompt;
	if (row.commit === null) return "working copy";
	return `${row.commit.sha} ${row.commit.subject} ${row.commit.author} ${row.commit.date}`;
}

export function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
