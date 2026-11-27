import type { EditToolDetails, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Container, MouseRegion, Text } from "@earendil-works/pi-tui";
import { DiffComponent } from "./diff-component.ts";
import { commitLog, hasHead, isGitRepo, repoRoot, workingTreeFiles } from "./git.ts";
import { type DiffTheme, toolHeader, writeDiff } from "./render.ts";
import { disposeSyntaxHighlighter, highlighterFor, initializeSyntaxHighlighter } from "./syntax.ts";
import { extractTurns } from "./turns.ts";
import { DiffViewer, errorMessage } from "./viewer.ts";

const COLLAPSED_LINES = { edit: 40, write: 10 };
const DEBUG = !!process.env.PI_DIFF_VIEW_DEBUG;

function outputText(result: any): string {
	return (result.content ?? [])
		.filter((block: any) => block?.type === "text")
		.map((block: any) => block.text ?? "")
		.join("\n");
}

function empty(): Text {
	return new Text("", 0, 0);
}

/** `write` has no old file to diff against, so its all-additions view uses a neutral surface. */
function diffView(
	toolName: "edit" | "write",
	diff: string,
	expanded: boolean,
	theme: DiffTheme,
	context: { args?: any; outputPad: number },
): DiffComponent {
	return new DiffComponent({
		diff,
		expanded,
		maxLines: COLLAPSED_LINES[toolName],
		theme,
		highlight: highlighterFor(context.args?.path, theme),
		allAdditions: toolName === "write",
		outputPad: context.outputPad,
	});
}

export default async function (pi: ExtensionAPI) {
	await initializeSyntaxHighlighter();
	// /new, /resume and /fork re-run this factory; keeping the highlighter across them saves a full reload.
	pi.on("session_shutdown", async (event) => {
		if (event.reason === "quit" || event.reason === "reload") await disposeSyntaxHighlighter();
	});
	if (DEBUG) console.error("[pi-diff-view] registered: edit/write unified diff renderer");
	pi.registerToolRenderer((toolName, next) => {
		if (toolName !== "edit" && toolName !== "write") return next();

		return {
			renderShell: "self",

			renderCall(args, theme, context) {
				const header = new Text(toolHeader(toolName, args, theme), context.outputPad, 0);
				const diff = toolName === "write" && typeof args?.content === "string" ? writeDiff(args.content) : "";
				if (!diff) return header;

				let expanded = context.expanded;
				if (toolName === "write") {
					// The host ignores clicks until a result exists. Keep a per-call override while write args stream,
					// but follow the host again whenever Ctrl+O changes its expanded state.
					const state = (context.state.diffView ??= {});
					if (state.hostExpanded !== expanded) {
						state.hostExpanded = expanded;
						state.expanded = expanded;
					}
					expanded = state.expanded;
				}

				const container = new Container();
				container.addChild(header);
				container.addChild(diffView(toolName, diff, expanded, theme, context));
				if (toolName !== "write") return container;
				return new MouseRegion(container, (event) => {
					if (event.type !== "click" || event.button !== "left") return undefined;
					context.state.diffView.expanded = !context.state.diffView.expanded;
					context.invalidate();
					return { handled: true };
				});
			},

			renderResult(result, options, theme, context) {
				if (options.isPartial) return empty();

				if (context.isError) {
					const output = outputText(result);
					return output ? new Text(theme.fg("error", output), context.outputPad, 0) : empty();
				}

				if (toolName === "write") return empty();

				const details = result.details as EditToolDetails | undefined;
				if (!details?.diff) return empty();
				return diffView(toolName, details.diff, options.expanded, theme, context);
			},
		};
	});

	pi.registerCommand("diff", {
		description: "Interactive diff viewer: workspace changes, per-turn changes, commit history",
		handler: async (_args, ctx) => {
			if (ctx.mode !== "tui") {
				ctx.ui.notify("/diff requires interactive mode", "error");
				return;
			}
			const cwd = ctx.sessionManager.getCwd();
			let repo = false;
			let root = cwd;
			let changes: Awaited<ReturnType<typeof workingTreeFiles>> = [];
			let commits: Awaited<ReturnType<typeof commitLog>> = [];
			if (await isGitRepo(cwd)) {
				repo = true;
				root = await repoRoot(cwd);
				// The commit log is independent of the working-tree scan; run them concurrently.
				const changesPromise = (async () => workingTreeFiles(root, await hasHead(root)))();
				const logPromise = commitLog(root).catch(() => null);
				try {
					changes = await changesPromise;
				} catch (error) {
					ctx.ui.notify(`git status failed: ${errorMessage(error)}`, "error");
				}
				commits = (await logPromise) ?? [];
			}
			const turns = extractTurns(ctx.sessionManager.getBranch());
			await ctx.ui.custom(
				(tui, theme, keybindings, done) =>
					new DiffViewer({
						tui,
						theme: theme as unknown as DiffTheme,
						keybindings,
						done: () => done(undefined),
						cwd,
						root,
						repo,
						changes,
						turns,
						commits,
					}),
				{
					// Cover the transcript as well: it otherwise keeps a live agent-output row above the viewer.
					overlay: true,
					overlayOptions: { anchor: "top-left", width: "100%", maxHeight: "100%" },
				},
			);
		},
	});
}
