import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import { promisify } from "node:util";
import { unifiedToDisplay } from "./diff-format.ts";
import { writeDiff } from "./render.ts";

/**
 * Thin git wrappers for the /diff viewer. Parsing lives in pure functions so tests can feed
 * fixtures without a repository; the exec wrappers only shuttle bytes.
 *
 * All commands run against the repository root (`repoRoot()`), because `git status` prints
 * root-relative paths and pathspecs resolve relative to the process cwd — running from a git
 * subdirectory would otherwise match nothing.
 */

const exec = promisify(execFile);
const EXEC_OPTIONS = { timeout: 15000, maxBuffer: 64 * 1024 * 1024 };
/** English messages (binary-file detection) and literal, unquoted UTF-8 paths everywhere. */
const GIT_ENV = { ...process.env, LC_ALL: "C", GIT_LITERAL_PATHSPECS: "1" };
/** Context matches the edit tool's diffs (4 lines); the viewer folds on demand instead. */
const DIFF_ARGS = ["--no-color", "--no-ext-diff", "--src-prefix=a/", "--dst-prefix=b/", "--unified=4"] as const;
/**
 * Git's binary-file marker stands on its own line; every hunk body line carries a ' ', '-', '+' or '\\'
 * prefix, so source, docs or tests that merely mention "Binary files ... differ" must not match.
 */
function isBinaryDiff(unified: string): boolean {
	return /^Binary files .+ differ$/m.test(unified) && !/^@@ /m.test(unified);
}

export interface ViewerFile {
	path: string;
	/** Pre-rename source, shown as `orig → path` in lists. */
	orig?: string;
	/** Status letter shown in lists (M/A/D/R/?…). */
	marker?: string;
	added?: number;
	removed?: number;
	op?: "edit" | "write";
	/** Display diff available without IO (per-turn entries). */
	display?: string;
	allAdditions?: boolean;
	note?: string;
	/** Loads the display diff (and new-side content for the full-file view) on demand. */
	load?: () => Promise<FileDetail>;
}

export interface FileDetail {
	/** Display-format diff; empty for rename-only or binary files (see `note`). */
	display: string;
	allAdditions?: boolean;
	note?: string;
	/** New-side file content; null when there is none to show (deleted/binary). */
	content?: () => Promise<string | null>;
}

export interface CommitEntry {
	sha: string;
	subject: string;
	author: string;
	date: string;
}

async function git(cwd: string, args: string[]): Promise<string> {
	const { stdout } = await exec("git", ["-c", "core.quotepath=false", ...args], { ...EXEC_OPTIONS, cwd, env: GIT_ENV });
	return stdout.toString();
}

export async function isGitRepo(cwd: string): Promise<boolean> {
	try {
		return (await git(cwd, ["rev-parse", "--is-inside-work-tree"])).trim() === "true";
	} catch {
		return false;
	}
}

/** Repository root for `cwd`, or `cwd` itself outside a repository. */
export async function repoRoot(cwd: string): Promise<string> {
	try {
		return (await git(cwd, ["rev-parse", "--show-toplevel"])).trim() || cwd;
	} catch {
		return cwd;
	}
}

export async function hasHead(cwd: string): Promise<boolean> {
	try {
		await git(cwd, ["rev-parse", "--verify", "HEAD"]);
		return true;
	} catch {
		return false;
	}
}

/** Parses `git status --porcelain=v1 -z` output into file entries. */
export function parseStatusZ(output: string): Array<{ path: string; orig?: string; x: string; y: string }> {
	const records = output.split("\0").filter((record) => record.length > 0);
	const entries: Array<{ path: string; orig?: string; x: string; y: string }> = [];
	for (let index = 0; index < records.length; index++) {
		const record = records[index]!;
		const x = record[0]!;
		const y = record[1]!;
		const path = record.slice(3);
		if (path === "") continue;
		if (x === "R" || x === "C" || y === "R" || y === "C") {
			// In -z format the rename destination comes first; the original follows in the next record.
			const orig = records[++index];
			if (orig !== undefined) entries.push({ path, orig, x, y });
			continue;
		}
		entries.push({ path, x, y });
	}
	return entries;
}

/** Parses NUL-delimited `git diff --numstat -z` output; rename records carry old and new paths separately. */
export function parseNumstat(output: string): Map<string, { added?: number; removed?: number }> {
	const map = new Map<string, { added?: number; removed?: number }>();
	const records = output.split("\0");
	for (let index = 0; index < records.length; index++) {
		const match = records[index]!.match(/^(\d+|-)\t(\d+|-)\t(.*)$/s);
		if (!match) continue;
		const [, added, removed, rawPath] = match;
		let path = rawPath!;
		if (path === "") {
			index += 2; // skip the old path and key the counts by the destination
			path = records[index] ?? "";
		}
		if (!path) continue;
		map.set(path, {
			added: added === "-" ? undefined : Number(added),
			removed: removed === "-" ? undefined : Number(removed),
		});
	}
	return map;
}

/** Parses `git log --pretty=format:…` output using the unit separator between fields. */
export function parseLog(output: string): CommitEntry[] {
	return output
		.split("\n")
		.map((line) => line.trim())
		.filter(Boolean)
		.map((line) => {
			const [sha, subject, author, date] = line.split("\x1f");
			return { sha: sha ?? "", subject: subject ?? "", author: author ?? "", date: date ?? "" };
		});
}

/** Parses NUL-delimited `git diff-tree -r --name-status -z` output. */
export function parseNameStatus(output: string): Array<{ path: string; orig?: string; status: string }> {
	const entries: Array<{ path: string; orig?: string; status: string }> = [];
	const records = output.split("\0");
	for (let index = 0; index < records.length; index++) {
		const status = records[index]!;
		if (!status) continue;
		const path = records[++index];
		if (!path) continue;
		if (status[0] === "R" || status[0] === "C") {
			const dest = records[++index];
			if (dest) entries.push({ path: dest, orig: path, status });
		} else entries.push({ path, status });
	}
	return entries;
}

function markerFor(x: string, y: string): string {
	if (x === "?" || y === "?") return "?";
	if (x === "R" || y === "R") return "R";
	if (x === "A" || y === "A") return "A";
	if (x === "D" || y === "D") return "D";
	if (x === "C" || y === "C") return "C";
	return "M";
}

async function countLines(root: string, path: string): Promise<number | undefined> {
	const { content } = await readTextFileMaybe(`${root}/${path}`);
	if (content === null) return undefined;
	return content.split("\n").length - (content.endsWith("\n") ? 1 : 0);
}

const MAX_READ = 2 * 1024 * 1024;

interface TextReadResult {
	content: string | null;
	binary: boolean;
	truncated: boolean;
}

/** Reads at most `maxRead` bytes and refuses binary or truncated content instead of presenting it as complete text. */
async function readTextFileMaybe(path: string, maxRead: number = MAX_READ): Promise<TextReadResult> {
	try {
		const handle = await fs.open(path, "r");
		try {
			const { size } = await handle.stat();
			const truncated = size > maxRead;
			const buffer = Buffer.alloc(Math.min(size, maxRead));
			await handle.read(buffer, 0, buffer.length, 0);
			// Git also treats a NUL in the initial buffer as a binary-file signal.
			const binary = buffer.subarray(0, 8000).includes(0);
			return { content: binary || truncated ? null : buffer.toString("utf8"), binary, truncated };
		} finally {
			await handle.close();
		}
	} catch {
		return { content: null, binary: false, truncated: false };
	}
}

/** Reads a complete UTF-8 text file; null when missing, unreadable, binary, or larger than `maxRead`. */
export async function readFileMaybe(path: string, maxRead: number = MAX_READ): Promise<string | null> {
	return (await readTextFileMaybe(path, maxRead)).content;
}

/**
 * Working-tree changes (staged and unstaged, plus untracked) with per-file +N/-N stats.
 * `root` must be the repository root. `head` is false in a repo without commits; every file is
 * then treated as new content.
 */
export async function workingTreeFiles(root: string, head: boolean): Promise<ViewerFile[]> {
	const status = await git(root, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]);
	const stats = new Map<string, { added?: number; removed?: number }>();
	if (head) {
		for (const [path, counts] of parseNumstat(await git(root, ["diff", "--no-color", "--numstat", "-z", "HEAD"]))) {
			stats.set(path, counts);
		}
	}
	const files: ViewerFile[] = [];
	for (const entry of parseStatusZ(status)) {
		const untracked = entry.x === "?";
		let counts = stats.get(entry.path);
		if (!counts && (untracked || !head)) {
			const lines = await countLines(root, entry.path);
			counts = { added: lines, removed: 0 };
		}
		const path = entry.path;
		files.push({
			path,
			orig: entry.orig,
			marker: markerFor(entry.x, entry.y),
			added: counts?.added,
			removed: counts?.removed,
			load: async () =>
				untracked || !head ? untrackedDetail(`${root}/${path}`) : workingTreeDetail(root, path),
		});
	}
	return files;
}

/** All-additions detail for files with no old side in git (untracked, unborn HEAD). */
async function untrackedDetail(path: string): Promise<FileDetail> {
	const { content, binary, truncated } = await readTextFileMaybe(path);
	if (binary) return { display: "", note: "binary file", content: async () => null };
	if (truncated) return { display: "", note: "file too large to preview (2 MiB limit)", content: async () => null };
	if (content === null) return { display: "", note: "unreadable file", content: async () => null };
	return { display: writeDiff(content), allAdditions: true, content: async () => content };
}

async function workingTreeDetail(root: string, path: string): Promise<FileDetail> {
	const unified = await git(root, ["diff", ...DIFF_ARGS, "HEAD", "--", path]);
	if (isBinaryDiff(unified)) return { display: "", note: "binary file", content: async () => null };
	const display = unifiedToDisplay(unified);
	return {
		display,
		note: display ? undefined : "renamed without content changes",
		content: async () => readFileMaybe(`${root}/${path}`),
	};
}

/** Commit history, oldest last, limited to `limit` entries. */
export async function commitLog(root: string, limit = 500): Promise<CommitEntry[]> {
	const output = await git(root, [
		"log",
		"-n",
		String(limit),
		"--date=short",
		"--pretty=format:%H%x1f%s%x1f%an%x1f%ad",
	]);
	return parseLog(output);
}

/** Files changed by a commit. */
export async function commitFiles(root: string, sha: string): Promise<ViewerFile[]> {
	const status = parseNameStatus(await git(root, ["diff-tree", "--no-commit-id", "--root", "-r", "--name-status", "-z", sha]));
	const stats = parseNumstat(await git(root, ["diff-tree", "--no-commit-id", "--root", "-r", "--numstat", "-z", sha]));
	return status.map((entry) => {
		const path = entry.path;
		const counts = stats.get(path);
		return {
			path,
			orig: entry.orig,
			marker: entry.status[0],
			added: counts?.added,
			removed: counts?.removed,
			load: async () => commitFileDetail(root, sha, path),
		} satisfies ViewerFile;
	});
}

async function commitFileDetail(root: string, sha: string, path: string): Promise<FileDetail> {
	const unified = await git(root, ["diff-tree", "--root", "-p", ...DIFF_ARGS, "--no-commit-id", sha, "--", path]);
	if (isBinaryDiff(unified)) return { display: "", note: "binary file", content: async () => null };
	return {
		display: unifiedToDisplay(unified),
		note: unified ? undefined : "no textual diff (for example a merge commit)",
		content: async () => {
			try {
				return await git(root, ["show", `${sha}:${path}`]);
			} catch {
				return null;
			}
		},
	};
}
