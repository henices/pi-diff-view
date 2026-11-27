import type { ViewerFile } from "./git.ts";
import { writeDiff } from "./render.ts";

/**
 * Reconstructs the changes each conversation turn made from the session branch: `edit` results
 * already carry a display diff, `write` content becomes an all-additions view. Changes made by
 * other tools (for example bash) are not tracked.
 */

export interface TurnData {
	index: number;
	prompt: string;
	files: ViewerFile[];
}

function userText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((block: any) => block?.type === "text")
		.map((block: any) => block.text ?? "")
		.join(" ")
		.trim();
}

export function extractTurns(entries: any[]): TurnData[] {
	const calls = new Map<string, { name: string; args: any }>();
	const turns: TurnData[] = [];
	let current: TurnData | null = null;
	const currentTurn = (): TurnData => {
		if (!current) {
			// A session can start with assistant work (resumed or forked sessions); keep an implicit turn.
			current = { index: turns.length, prompt: "(session start)", files: [] };
			turns.push(current);
		}
		return current;
	};

	for (const entry of entries) {
		if (entry?.type !== "message") continue;
		const message = entry.message;
		if (!message) continue;

		if (message.role === "assistant") {
			for (const block of message.content ?? []) {
				if (block?.type === "toolCall") calls.set(block.id, { name: block.name, args: block.arguments });
			}
		} else if (message.role === "user") {
			const prompt = userText(message.content).replace(/\s+/g, " ").trim();
			current = { index: turns.length, prompt: prompt ? prompt.slice(0, 80) : "(no text)", files: [] };
			turns.push(current);
		} else if (message.role === "toolResult" && !message.isError) {
			const call = calls.get(message.toolCallId);
			const path = call?.args?.path;
			if (typeof path !== "string" || !path) continue;
			if (message.toolName === "edit" && typeof message.details?.diff === "string") {
				currentTurn().files.push({ path, op: "edit", marker: "M", display: message.details.diff });
			} else if (message.toolName === "write" && typeof call?.args?.content === "string") {
				currentTurn().files.push({
					path,
					op: "write",
					marker: "A",
					display: writeDiff(call.args.content),
					allAdditions: true,
					note: "new file",
				});
			}
		}
	}
	return turns.filter((turn) => turn.files.length > 0);
}
