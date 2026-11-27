import { diffWords } from "diff";
import {
	backgroundAnsi,
	type Color,
	colorToOkhsl,
	colorToRgb,
	foregroundAnsi,
	getKeybindings,
	indexedColor,
	mixColors,
	okhslColor,
	rgbColor,
	stripTerminalSequences,
	type TerminalColorMode,
	visibleWidth,
	wrapTextWithAnsi,
} from "@earendil-works/pi-tui";

export interface DiffTheme {
	name?: string;
	getColorMode: () => TerminalColorMode;
	colors: {
		toolDiffAdded: Color;
		toolDiffRemoved: Color;
		toolPendingBg: Color;
		toolSuccessBg: Color;
		toolErrorBg: Color;
		toolTitle: Color;
		toolOutput: Color;
		syntaxComment?: Color;
		syntaxKeyword?: Color;
		syntaxFunction?: Color;
		syntaxVariable?: Color;
		syntaxString?: Color;
		syntaxNumber?: Color;
		syntaxType?: Color;
		syntaxOperator?: Color;
		syntaxPunctuation?: Color;
	};
	fg(color: any, text: string): string;
	bold(text: string): string;
	style(text: string, options: { bg: Color }): string;
}

/** Tokenizes one block of source into one ANSI-colored string per input line. */
export type CodeHighlighter = (code: string) => string[];

type Prefix = "+" | "-" | " ";

interface DiffLine {
	prefix: Prefix;
	lineNumber: string;
	/** Tab-expanded, as it will be displayed. */
	content: string;
}

/** Parses one line of pi's display diff (`<prefix><padded number> <content>`). */
export function parseDiffLine(line: string): DiffLine | undefined {
	const match = line.match(/^([+\- ])(\s*\d*) (.*)$/);
	if (!match) return undefined;
	return { prefix: match[1] as Prefix, lineNumber: match[2], content: match[3].replace(/\t/g, "   ") };
}

/** pi separates hunks with an unnumbered ` ... ` row. */
export function isSeparator(line: DiffLine): boolean {
	return !line.lineNumber.trim() && line.content === "...";
}

/** Source lines shared by every display-diff producer: CRLF-normalized, trailing blank dropped. */
export function displaySourceLines(content: string): string[] {
	const lines = content.replace(/\r\n?/g, "\n").split("\n");
	if (lines.at(-1) === "") lines.pop();
	return lines;
}

const GUTTER_TOKENS: Record<Prefix, string> = { "+": "toolDiffAdded", "-": "toolDiffRemoved", " ": "toolDiffContext" };

function luminance(color: Color): number {
	const { r, g, b } = colorToRgb(color);
	const channel = (value: number) => {
		const srgb = value / 255;
		return srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
	};
	return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}

export function contrastRatio(first: Color, second: Color): number {
	const a = luminance(first);
	const b = luminance(second);
	return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

/** The color the terminal will actually show for `color` in `mode`. */
function quantizedColor(color: Color, mode: TerminalColorMode, background: boolean): Color {
	const ansi = background ? backgroundAnsi(color, mode) : foregroundAnsi(color, mode);
	const truecolor = ansi.match(/(?:38|48);2;(\d+);(\d+);(\d+)/);
	if (truecolor) return rgbColor(Number(truecolor[1]), Number(truecolor[2]), Number(truecolor[3]));
	const indexed = ansi.match(/(?:38|48);5;(\d+)/);
	if (indexed) return indexedColor(Number(indexed[1]));
	throw new Error(`Unsupported terminal color sequence: ${JSON.stringify(ansi)}`);
}

/** Moves `foreground` toward `preferred` (or black/white) until it reads at WCAG 4.5:1 on `background`. */
function ensureContrast(foreground: Color, background: Color, preferred: Color, mode: TerminalColorMode): Color {
	const ratio = (color: Color) => contrastRatio(quantizedColor(color, mode, false), background);
	if (ratio(foreground) >= 4.5) return foreground;

	const black = rgbColor(0, 0, 0);
	const white = rgbColor(255, 255, 255);
	const fallback = ratio(black) >= ratio(white) ? black : white;
	const target = ratio(preferred) >= 4.5 ? preferred : fallback;
	let low = 0;
	let high = 1;
	for (let i = 0; i < 12; i++) {
		const amount = (low + high) / 2;
		if (ratio(mixColors(foreground, target, amount, "srgb")) >= 4.5) high = amount;
		else low = amount;
	}
	const result = mixColors(foreground, target, high, "srgb");
	return ratio(result) >= 4.5 ? result : fallback;
}

/** Preserve a syntax token's OKHSL hue/saturation and move only its lightness toward readability. */
function ensureSyntaxContrast(foreground: Color, background: Color, mode: TerminalColorMode): Color {
	const ratio = (color: Color) => contrastRatio(quantizedColor(color, mode, false), background);
	if (ratio(foreground) >= 4.5) return foreground;

	const black = rgbColor(0, 0, 0);
	const white = rgbColor(255, 255, 255);
	const fallback = ratio(black) >= ratio(white) ? black : white;
	const target = ratio(white) >= ratio(black) ? 1 : 0;
	const { h, s, l } = colorToOkhsl(foreground);
	const at = (amount: number) => okhslColor(h, s, l + (target - l) * amount);
	let low = 0;
	let high = 1;
	for (let i = 0; i < 12; i++) {
		const amount = (low + high) / 2;
		if (ratio(at(amount)) >= 4.5) high = amount;
		else low = amount;
	}
	const result = at(high);
	return ratio(result) >= 4.5 ? result : fallback;
}

/** Adjust only Shiki's foreground SGRs; token text, resets and other sequences stay untouched. */
function protectSyntaxContrast(code: string, background: Color, theme: DiffTheme): string {
	const mode = theme.getColorMode();
	const shown = quantizedColor(background, mode, true);
	const protect = (color: Color) => foregroundAnsi(ensureSyntaxContrast(color, shown, mode), mode);
	return code
		.replace(/\x1b\[38;2;(\d+);(\d+);(\d+)m/g, (_sequence, red, green, blue) =>
			protect(rgbColor(Number(red), Number(green), Number(blue))),
		)
		.replace(/\x1b\[38;5;(\d+)m/g, (_sequence, index) => protect(indexedColor(Number(index))));
}

/** ANSI background sequence plus a foreground sequence that is contrast-protected against it. */
interface Surface {
	background: string;
	foreground: string;
}

interface ChangeStyle {
	background: Color;
	/** Sequences for the whole row and its bold word-level emphasis. */
	row: Surface;
}

function changeStyles(theme: DiffTheme, allAdditions = false): Record<"+" | "-", ChangeStyle> {
	const mode = theme.getColorMode();
	const surface = (background: Color): Surface => {
		const shown = quantizedColor(background, mode, true);
		return {
			background: backgroundAnsi(background, mode),
			foreground: foregroundAnsi(ensureContrast(theme.colors.toolOutput, shown, theme.colors.toolTitle, mode), mode),
		};
	};
	const style = (background: Color): ChangeStyle => ({ background, row: surface(background) });
	return {
		"+": style(allAdditions ? theme.colors.toolPendingBg : theme.colors.toolSuccessBg),
		"-": style(theme.colors.toolErrorBg),
	};
}

/**
 * Tokenizes the new-side source (context and `+` lines) hunk by hunk so context lines get tokenizer
 * state from their neighbours. Hunks must not share state across the ` ... ` gap. Edit and write read
 * context and `+` rows from the result.
 */
function highlightDiffBlocks(parsed: Array<DiffLine | undefined>, highlight: CodeHighlighter): Map<number, string> {
	const highlighted = new Map<number, string>();
	let block: number[] = [];
	const flush = () => {
		if (!block.length) return;
		const lines = highlight(block.map((index) => parsed[index]!.content).join("\n"));
		if (lines.length !== block.length) throw new Error("Shiki returned an unexpected line count");
		block.forEach((index, position) => highlighted.set(index, lines[position]));
		block = [];
	};
	parsed.forEach((line, index) => {
		if (!line || line.prefix === "-") return;
		if (isSeparator(line)) flush();
		else block.push(index);
	});
	flush();
	return highlighted;
}

function renderWordDiff(oldContent: string, newContent: string): { oldLine: string; newLine: string } {
	// Reuse the row surface: bold marks changed words without deriving another background color.
	// Leading whitespace of the first changed part stays unbolded so indentation is not emphasized.
	const emphasize = (value: string, first: boolean) => {
		const leading = first ? value.match(/^\s*/)![0] : "";
		const rest = value.slice(leading.length);
		// Do not use theme.bold(): Chalk drops styling when colors are disabled (for example, piped previews).
		return rest ? `${leading}\x1b[1m${rest}\x1b[22m` : leading;
	};
	let oldLine = "";
	let newLine = "";
	let firstRemoved = true;
	let firstAdded = true;
	for (const part of diffWords(oldContent, newContent)) {
		if (part.removed) {
			oldLine += emphasize(part.value, firstRemoved);
			firstRemoved = false;
		} else if (part.added) {
			newLine += emphasize(part.value, firstAdded);
			firstAdded = false;
		} else {
			oldLine += part.value;
			newLine += part.value;
		}
	}
	// diffWords normalizes whitespace: a common part carries the new side's spacing, so a pair that differs
	// in whitespace cannot be rebuilt word by word and is shown plain instead.
	if (stripTerminalSequences(oldLine) !== oldContent || stripTerminalSequences(newLine) !== newContent) {
		return { oldLine: oldContent, newLine: newContent };
	}
	return { oldLine, newLine };
}

/** Word-level emphasis for every lone `-` line followed by a lone `+` line. */
function wordDiffLines(parsed: Array<DiffLine | undefined>): Map<number, string> {
	const rendered = new Map<number, string>();
	for (let index = 0; index + 1 < parsed.length; index++) {
		if (parsed[index]?.prefix !== "-" || parsed[index + 1]?.prefix !== "+") continue;
		if (parsed[index - 1]?.prefix === "-" || parsed[index + 2]?.prefix === "+") continue;
		const pair = renderWordDiff(parsed[index]!.content, parsed[index + 1]!.content);
		rendered.set(index, pair.oldLine);
		rendered.set(index + 1, pair.newLine);
	}
	return rendered;
}

/** Copy word-diff bold ranges onto Shiki's SGR-colored rendering of the same source line. */
function applyWordEmphasis(code: string, emphasized: string): string {
	if (stripTerminalSequences(code) !== stripTerminalSequences(emphasized)) return code;
	const events: Array<{ offset: number; sequence: string }> = [];
	let cursor = 0;
	let visible = 0;
	let boldStart: number | undefined;
	for (const match of emphasized.matchAll(/\x1b\[(1|22)m/g)) {
		visible += stripTerminalSequences(emphasized.slice(cursor, match.index)).length;
		if (match[1] === "1") boldStart = visible;
		else if (boldStart !== undefined) {
			events.push({ offset: boldStart, sequence: "\x1b[1m" }, { offset: visible, sequence: "\x1b[22m" });
			boldStart = undefined;
		}
		cursor = match.index + match[0].length;
	}
	if (!events.length) return code;

	let output = "";
	let offset = 0;
	let event = 0;
	const ansi = /\x1b\[[0-9;]*m/y;
	for (let index = 0; index <= code.length;) {
		while (events[event]?.offset === offset) output += events[event++].sequence;
		if (index === code.length) break;
		ansi.lastIndex = index;
		const match = ansi.exec(code);
		if (match) {
			output += match[0];
			index = ansi.lastIndex;
		} else {
			output += code[index];
			index++;
			offset++;
		}
	}
	return output;
}

/** One rendered entry per diff line; an entry holds several rows once wrapped to `width`. */
function colorDiffLines(
	lines: string[],
	theme: DiffTheme,
	width: number,
	highlight?: CodeHighlighter,
	/** All-additions view (`write`): use the neutral addition surface. */
	allAdditions?: boolean,
): string[] {
	const parsed = lines.map(parseDiffLine);
	const styles = changeStyles(theme, allAdditions);
	const blocks = highlight ? highlightDiffBlocks(parsed, highlight) : undefined;
	const words = wordDiffLines(parsed);

	return lines.map((line, index) => {
		const entry = parsed[index];
		if (!entry) return theme.fg("toolDiffContext", line);
		if (isSeparator(entry)) return theme.fg("muted", line);

		const style = entry.prefix === " " ? undefined : styles[entry.prefix];
		// No gutter bar: the sign rides on the line number inside the change background (surface
		// foreground, contrast-protected); context rows keep a blank sign column, so every content
		// column starts at lineNumber.length + 3 and wrapped rows indent by the same run.
		const gutter = style
			? `${entry.lineNumber}${entry.prefix}  `
			: `${theme.fg(GUTTER_TOKENS[entry.prefix], entry.lineNumber)}   `;
		const gutterWidth = entry.lineNumber.length + 3;
		const contentWidth = Math.max(1, width - gutterWidth);
		let code: string;
		// Added rows keep their word emphasis, now overlaid on token colors. Removed rows stay monochrome
		// because the highlighter tokenizes the new-side source and has no old-side token stream.
		const syntax = entry.prefix === "+" ? blocks?.get(index) : undefined;
		if (syntax) {
			const emphasized = words.get(index);
			const highlighted = emphasized ? applyWordEmphasis(syntax, emphasized) : syntax;
			code = style ? protectSyntaxContrast(highlighted, style.background, theme) : highlighted;
		} else if (style) code = `${style.row.foreground}${words.get(index) ?? entry.content}\x1b[39m`;
		else if (blocks) {
			const highlighted = blocks.get(index);
			if (highlighted === undefined) throw new Error(`Missing Shiki output for diff line ${index + 1}`);
			code = highlighted;
		} else code = theme.fg("toolOutput", entry.content);

		return wrapTextWithAnsi(code, contentWidth)
			.map((row, position) => {
				if (!style) return `${position === 0 ? gutter : " ".repeat(gutterWidth)}${row}`;
				// Changed rows are one full-width surface: gutter, content, and the padding that keeps
				// every row at `width` all sit inside the background.
				return theme.style(
					`${position === 0 ? `${style.row.foreground}${gutter}` : " ".repeat(gutterWidth)}${row}${" ".repeat(Math.max(0, contentWidth - visibleWidth(row)))}`,
					{ bg: style.background },
				);
			})
			.join("\n");
	});
}

/** pi-diff-style unified rows with full-width change backgrounds. */
export function colorDiff(
	diff: string,
	theme: DiffTheme,
	width: number,
	highlight?: CodeHighlighter,
	allAdditions?: boolean,
): string {
	return colorDiffLines(diff.split("\n"), theme, width, highlight, allAdditions).join("\n");
}

/** Like {@link colorDiff}, but keeps one entry (itself one or more wrapped rows) per diff line. */
export function colorDiffRows(
	diff: string,
	theme: DiffTheme,
	width: number,
	highlight?: CodeHighlighter,
	allAdditions?: boolean,
): string[][] {
	if (!diff) return [];
	return colorDiffLines(diff.split("\n"), theme, width, highlight, allAdditions).map((line) => line.split("\n"));
}

export function diffSummary(diff: string, theme: DiffTheme): string {
	let added = 0;
	let removed = 0;
	for (const line of diff.split("\n")) {
		const prefix = parseDiffLine(line)?.prefix;
		if (prefix === "+") added++;
		else if (prefix === "-") removed++;
	}
	const parts: string[] = [];
	if (added) parts.push(theme.fg("toolDiffAdded", `+${added}`));
	if (removed) parts.push(theme.fg("toolDiffRemoved", `-${removed}`));
	return parts.join(" ") || theme.fg("muted", "no changes");
}

/** pi renders `alt` as `option` on macOS in key hints. */
function keyDisplay(key: string): string {
	return key
		.split("+")
		.map((part) => (part === "alt" && process.platform === "darwin" ? "option" : part))
		.join("+");
}

/** `(N more lines, ctrl+o to expand)`, pi's truncation notice without the leading ellipsis: the
 * footer sits under the line-number gutter, where `...` would read as a diff row. */
export function moreLinesNotice(hidden: number, theme: DiffTheme): string {
	// Outside interactive pi (tests, exports) no app bindings are installed; fall back to pi's default.
	const bound = getKeybindings().getResolvedBindings()["app.tools.expand"];
	const keys = (Array.isArray(bound) ? bound : bound ? [bound] : ["ctrl+o"]).map(keyDisplay).join("/");
	return `${theme.fg("muted", `(${hidden} more lines,`)} ${theme.fg("dim", keys)}${theme.fg("muted", " to expand")}${theme.fg("muted", ")")}`;
}

/** 0 when every diff line is shown; otherwise how many the collapsed footer counts. The one place
 * holding the collapse rule, so the footer can never disagree with the truncated body. */
export function diffOverflow(diff: string, expanded: boolean, maxLines: number): number {
	return expanded ? 0 : Math.max(0, diff.split("\n").length - maxLines);
}

/**
 * The diff rows shown before the expansion footer: every row when expanded, otherwise the first
 * `maxLines` rows, keeping the prefix identical to the expanded view. The collapse rule itself
 * lives in `diffOverflow`.
 */
export function limitDiff(
	diff: string,
	expanded: boolean,
	maxLines: number,
	theme: DiffTheme,
	width: number,
	highlight?: CodeHighlighter,
	allAdditions?: boolean,
): string {
	const overflow = diffOverflow(diff, expanded, maxLines);
	const cut = overflow > 0;
	const lines = diff.split("\n");
	// Word pairing looks at most two lines past the cut (one `-` then one `+`); Shiki state only flows
	// forward, so rendering the prefix gives the same rows as the expanded view without the full cost.
	const rows = colorDiffLines(cut ? lines.slice(0, maxLines + 2) : lines, theme, width, highlight, allAdditions);
	return (cut ? rows.slice(0, maxLines) : rows).join("\n");
}

/** `write` has no old-file diff in its result, so present its content as additions. */
export function writeDiff(content: string): string {
	const lines = displaySourceLines(content);
	const width = String(Math.max(lines.length, 1)).length;
	return lines.map((line, index) => `+${String(index + 1).padStart(width)} ${line}`).join("\n");
}

export function toolHeader(name: string, args: any, theme: DiffTheme): string {
	const path = args?.path;
	const title = theme.fg("toolTitle", theme.bold(name));
	return typeof path === "string" && path ? `${title} ${theme.fg("accent", path)}` : title;
}
