import { displaySourceLines, isSeparator, parseDiffLine } from "./render.ts";

/**
 * Pure helpers that translate between git's unified diff format and pi's display diff format
 * (`<prefix><padded number> <content>` rows separated by ` ... ` rows), plus the visibility
 * transforms the interactive viewer layers on top (context folding, changes-only, full file).
 */

/** One parsed display row. */
export interface DisplayLine {
	prefix: "+" | "-" | " ";
	number: number;
	content: string;
	separator: boolean;
}

export function parseDisplayLine(line: string): DisplayLine | undefined {
	const parsed = parseDiffLine(line);
	if (!parsed) return undefined;
	if (isSeparator(parsed)) return { prefix: " ", number: 0, content: "", separator: true };
	return { prefix: parsed.prefix, number: Number(parsed.lineNumber), content: parsed.content, separator: false };
}

/** Hunk separator row, padded to the line-number gutter like pi's edit diffs. */
function separatorRow(width: number): string {
	return " ".repeat(width + 1) + " ...";
}

function isSeparatorRow(line: string): boolean {
	return parseDisplayLine(line)?.separator === true;
}

function numberWidth(lines: string[]): number {
	let max = 1;
	for (const line of lines) {
		const number = parseDisplayLine(line)?.number ?? 0;
		if (number > max) max = number;
	}
	return String(max).length;
}

/**
 * Converts the unified diff of a single file into display rows. `+`/`-` rows carry the new/old
 * line number, context rows the new one, and hunks are joined by ` ... ` rows. Headers, mode
 * lines and `\ No newline` markers are skipped; a rename-only or binary diff yields "".
 */
export function unifiedToDisplay(unified: string): string {
	const rows: Array<{ prefix: "+" | "-" | " "; number: number; content: string; separator?: boolean }> = [];
	let oldNo = 0;
	let newNo = 0;
	let inHunk = false;
	for (const rawLine of unified.split("\n")) {
		const raw = rawLine.replace(/\r$/, ""); // CRLF check-out leaves the carriage return on unified rows
		if (raw.startsWith("@@")) {
			const match = raw.match(/^@@+ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
			if (!match) continue;
			if (inHunk && rows.length) rows.push({ prefix: " ", number: 0, content: "", separator: true });
			oldNo = Number(match[1]);
			newNo = Number(match[2]);
			inHunk = true;
			continue;
		}
		if (!inHunk) continue; // `diff --git`, `index`, mode lines, `---`/`+++`, rename headers
		const char = raw[0];
		if (char !== "+" && char !== "-" && char !== " ") continue; // `\ No newline at end of file`
		if (char === "+") rows.push({ prefix: "+", number: newNo++, content: raw.slice(1) });
		else if (char === "-") rows.push({ prefix: "-", number: oldNo++, content: raw.slice(1) });
		else {
			rows.push({ prefix: " ", number: newNo, content: raw.slice(1) });
			oldNo++;
			newNo++;
		}
	}
	// A spread (`Math.max(...rows)`) overflows the stack near ~125k rows; a loop does not.
	let maxNumber = 1;
	for (const row of rows) if (row.number > maxNumber) maxNumber = row.number;
	const width = String(maxNumber).length;
	return rows
		.map((row) => (row.separator ? separatorRow(width) : `${row.prefix}${String(row.number).padStart(width)} ${row.content}`))
		.join("\n");
}

/** Collapses context runs farther than `keep` rows from any change into single ` ... ` rows. */
export function foldDisplayLines(lines: string[], keep = 2): string[] {
	const keepIndex = new Set<number>();
	lines.forEach((line, index) => {
		const parsed = parseDisplayLine(line);
		if (parsed && !parsed.separator && parsed.prefix !== " ") {
			for (let delta = -keep; delta <= keep; delta++) keepIndex.add(index + delta);
		}
	});
	const separator = separatorRow(numberWidth(lines));
	const out: string[] = [];
	for (const [index, line] of lines.entries()) {
		if (keepIndex.has(index)) {
			out.push(line);
		} else if (out.at(-1) !== separator) {
			out.push(separator);
		}
	}
	while (out.length && isSeparatorRow(out[0])) out.shift();
	while (out.length && isSeparatorRow(out.at(-1)!)) out.pop();
	return out;
}

/** Keeps only `+`/`-` rows; neighbouring hunks simply concatenate. */
export function changesOnlyLines(lines: string[]): string[] {
	return lines.filter((line) => {
		const parsed = parseDisplayLine(line);
		return parsed !== undefined && !parsed.separator && parsed.prefix !== " ";
	});
}

/** Plain text of each display row, for search and match counting. */
export function plainDisplayLines(lines: string[]): string[] {
	return lines.map((line) => parseDisplayLine(line)?.content ?? line);
}

/** Indices of `+`/`-` rows. */
export function changedLineIndices(lines: string[]): number[] {
	return lines.flatMap((line, index) => {
		const parsed = parseDisplayLine(line);
		return parsed && !parsed.separator && parsed.prefix !== " " ? [index] : [];
	});
}

/** New-side line numbers marked `+` in a display diff. */
export function addedLineNumbers(lines: string[]): Set<number> {
	const numbers = new Set<number>();
	for (const line of lines) {
		const parsed = parseDisplayLine(line);
		if (parsed && !parsed.separator && parsed.prefix === "+") numbers.add(parsed.number);
	}
	return numbers;
}

/**
 * Builds the full-file view: every line of the new side, changed lines marked `+` so they get the
 * addition surface. Returns null when the content is not available (deleted file, binary, …).
 */
/** The full-file view refuses files beyond this many source lines (one encoding of the limit). */
export const MAX_FULL_VIEW_LINES = 20000;

/** True exactly when `fullFileDisplay` would refuse `content` for size. */
export function tooLargeForFullView(content: string): boolean {
	return displaySourceLines(content).length > MAX_FULL_VIEW_LINES;
}

export function fullFileDisplay(
	content: string | null,
	changed: Set<number>,
	maxLines: number = MAX_FULL_VIEW_LINES,
): string | null {
	if (content === null) return null;
	const lines = displaySourceLines(content);
	if (lines.length > maxLines) return null;
	const width = String(Math.max(lines.length, 1)).length;
	return lines
		.map((line, index) => `${changed.has(index + 1) ? "+" : " "}${String(index + 1).padStart(width)} ${line}`)
		.join("\n");
}
