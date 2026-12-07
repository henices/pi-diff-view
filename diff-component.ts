import type { Component } from "@earendil-works/pi-tui";
import { type CodeHighlighter, type DiffTheme, diffOverflow, diffSummary, limitDiff, moreLinesNotice } from "./render.ts";

interface DiffComponentOptions {
	diff: string;
	expanded: boolean;
	maxLines: number;
	theme: DiffTheme;
	highlight?: CodeHighlighter;
	/** When false, render unhighlighted without caching so the next frame highlights once ready. */
	highlightReady?: () => boolean;
	/** All-additions view (`write`): use the neutral addition surface. */
	allAdditions?: boolean;
	outputPad: number;
}

/**
 * Lays the diff out for the current terminal width. pi-tui renders every child each frame and expects
 * leaf components to hand back the same strings while nothing changed, hence the width-keyed cache.
 */
export class DiffComponent implements Component {
	private readonly options: DiffComponentOptions;
	private cachedWidth?: number;
	private cachedLines?: string[];

	constructor(options: DiffComponentOptions) {
		this.options = options;
	}

	render(width: number): string[] {
		if (this.cachedLines && this.cachedWidth === width) return this.cachedLines;

		// Same clamp as pi-tui's Text, so the header line above (a Text with the same outputPad) lines up.
		const paddingX = Math.min(this.options.outputPad, Math.max(0, Math.floor((width - 1) / 2)));
		const contentWidth = Math.max(1, width - paddingX * 2);
		const margin = " ".repeat(paddingX);
		const { diff, expanded, maxLines, theme, highlight, highlightReady, allAdditions } = this.options;
		const ready = !highlight || !highlightReady || highlightReady();
		const rule = theme.fg("borderMuted", "─".repeat(contentWidth));
		const overflow = diffOverflow(diff, expanded, maxLines);
		const body = limitDiff(diff, expanded, maxLines, theme, contentWidth, ready ? highlight : undefined, allAdditions);
		// The hint floats on its own row below a blank one, so it never crowds the diff rows above it.
		const footer = overflow ? ["", moreLinesNotice(overflow, theme)] : [];
		const lines = [diffSummary(diff, theme), rule, body, ...footer, rule]
			.join("\n")
			.split("\n")
			.map((row) => (row ? margin + row : row));
		if (ready) {
			this.cachedWidth = width;
			this.cachedLines = lines;
		}
		return lines;
	}

	invalidate(): void {
		this.cachedWidth = undefined;
		this.cachedLines = undefined;
	}
}
