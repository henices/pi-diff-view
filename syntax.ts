import { extname } from "node:path";
import { type Color, colorToHex, foregroundAnsi, mixColors, parseColor } from "@earendil-works/pi-tui";
import { type BundledLanguage, type BundledTheme, createHighlighter, type Highlighter } from "shiki";
import type { CodeHighlighter, DiffTheme } from "./render.ts";

const LANGUAGE_BY_EXTENSION: Record<string, BundledLanguage> = {
	ts: "typescript",
	tsx: "tsx",
	js: "javascript",
	jsx: "jsx",
	mjs: "javascript",
	cjs: "javascript",
	py: "python",
	rb: "ruby",
	rs: "rust",
	go: "go",
	java: "java",
	c: "c",
	h: "c",
	cpp: "cpp",
	cc: "cpp",
	cxx: "cpp",
	hpp: "cpp",
	cs: "csharp",
	swift: "swift",
	kt: "kotlin",
	html: "html",
	css: "css",
	scss: "scss",
	json: "json",
	yaml: "yaml",
	yml: "yaml",
	toml: "toml",
	md: "markdown",
	sql: "sql",
	sh: "bash",
	bash: "bash",
	zsh: "bash",
	lua: "lua",
	php: "php",
	dart: "dart",
	xml: "xml",
	graphql: "graphql",
	svelte: "svelte",
	vue: "vue",
};

const SHIKI_THEME_BY_PI_NAME: Record<string, BundledTheme> = {
	"flow-one-dark-pro": "one-dark-pro",
	"flow-github-dark": "github-dark",
	"flow-solarized-dark": "solarized-dark",
	"flow-dracula": "dracula",
	"flow-nord": "nord",
	"flow-rose-pine": "rose-pine",
	"flow-gruvbox": "gruvbox-dark-medium",
	"flow-tokyo-night": "tokyo-night",
	"flow-catppuccin-frappe": "catppuccin-frappe",
	"flow-catppuccin-macchiato": "catppuccin-macchiato",
	"flow-catppuccin-mocha": "catppuccin-mocha",
	"flow-monokai": "monokai",
	"flow-material": "material-theme",
	"flow-oceanic-next": "material-theme-ocean",
	"flow-ayu-mirage": "ayu-mirage",
	"flow-everforest": "everforest-dark",
	"flow-kanagawa": "kanagawa-wave",
	"flow-synthwave84": "synthwave-84",
};

const SHIKI_THEMES: BundledTheme[] = [...new Set(["github-dark" as const, ...Object.values(SHIKI_THEME_BY_PI_NAME)])];
const LANGUAGES = [...new Set(Object.values(LANGUAGE_BY_EXTENSION))];
const THEME_TOKENS = [
	"toolOutput",
	"syntaxComment",
	"syntaxKeyword",
	"syntaxFunction",
	"syntaxVariable",
	"syntaxString",
	"syntaxNumber",
	"syntaxType",
	"syntaxOperator",
	"syntaxPunctuation",
] as const;

type SyntaxToken = (typeof THEME_TOKENS)[number];

let highlighter: Highlighter | undefined;
let initialization: Promise<Highlighter> | undefined;
const cache = new Map<string, string[]>();

export function isSyntaxHighlighterReady(): boolean {
	return highlighter !== undefined;
}

export function initializeSyntaxHighlighter(): Promise<void> {
	initialization ??= createHighlighter({ themes: SHIKI_THEMES, langs: LANGUAGES });
	const pending = initialization;
	return pending.then((instance) => {
		// A dispose that raced this load has already cleared `initialization`; it disposes `instance` itself.
		if (initialization === pending) highlighter = instance;
	});
}

export async function disposeSyntaxHighlighter(): Promise<void> {
	const pending = initialization;
	initialization = undefined;
	highlighter = undefined;
	cache.clear();
	if (pending) (await pending).dispose();
}

function languageForPath(path: string): BundledLanguage | undefined {
	return LANGUAGE_BY_EXTENSION[extname(path).slice(1).toLowerCase()];
}

function shikiThemeFor(theme: DiffTheme): BundledTheme | undefined {
	return theme.name ? SHIKI_THEME_BY_PI_NAME[theme.name] : undefined;
}

function themeKey(theme: DiffTheme): string {
	const colors = THEME_TOKENS.map((token) => colorToHex(theme.colors[token] ?? theme.colors.toolOutput)).join("|");
	return `${shikiThemeFor(theme) ?? "pi-scopes"}|${theme.getColorMode()}|${colors}`;
}

function colorForScopes(scopes: string[], theme: DiffTheme): Color {
	const has = (fragment: string) => scopes.some((scope) => scope.includes(fragment));
	let token: SyntaxToken = "toolOutput";
	if (has("comment")) token = "syntaxComment";
	else if (has("string")) token = "syntaxString";
	else if (has("constant.numeric")) token = "syntaxNumber";
	else if (has("keyword.operator")) token = "syntaxOperator";
	else if (has("keyword") || has("storage.type") || has("storage.modifier") || has("constant.language")) {
		token = "syntaxKeyword";
	} else if (has("entity.name.function") || has("support.function")) token = "syntaxFunction";
	else if (has("entity.name.type") || has("entity.name.class") || has("support.type") || has("support.class")) {
		token = "syntaxType";
	} else if (has("variable") || has("entity.name.variable") || has("support.variable") || has("attribute")) {
		token = "syntaxVariable";
	} else if (has("punctuation") || has("meta.brace") || has("meta.delimiter")) token = "syntaxPunctuation";
	return theme.colors[token] ?? theme.colors.toolOutput;
}

function cacheSet(key: string, lines: string[]): string[] {
	cache.delete(key);
	cache.set(key, lines);
	if (cache.size > 192) cache.delete(cache.keys().next().value!);
	return lines;
}

function parseShikiColor(color: string, background: Color): Color {
	if (/^#[0-9a-f]{8}$/i.test(color)) {
		const alpha = Number.parseInt(color.slice(7), 16) / 255;
		return mixColors(background, parseColor(color.slice(0, 7)), alpha, "srgb");
	}
	return parseColor(color);
}

function highlightBlock(code: string, language: BundledLanguage, theme: DiffTheme): string[] {
	if (!highlighter) throw new Error("Shiki highlighter is not initialized");
	const key = `${themeKey(theme)}\0${language}\0${code}`;
	const cached = cache.get(key);
	if (cached) return cacheSet(key, cached);

	const shikiTheme = shikiThemeFor(theme);
	// Scope explanations cost ~4x tokenization time and are only needed for the Pi-scope-color fallback.
	const result = highlighter.codeToTokens(code, {
		lang: language,
		theme: shikiTheme ?? "github-dark",
		includeExplanation: !shikiTheme,
	});
	const background = parseShikiColor(result.bg, theme.colors.toolPendingBg);
	const lines = result.tokens.map((tokens) =>
		tokens
			.map((token) => {
				const color =
					shikiTheme && token.color
						? parseShikiColor(token.color, background)
						: colorForScopes(token.explanation?.flatMap((entry) => entry.scopes.map((scope) => scope.scopeName)) ?? [], theme);
				return `${foregroundAnsi(color, theme.getColorMode())}${token.content}\x1b[39m`;
			})
			.join(""),
	);
	return cacheSet(key, lines);
}

export function highlighterFor(path: unknown, theme: DiffTheme): CodeHighlighter | undefined {
	const language = typeof path === "string" ? languageForPath(path) : undefined;
	return language && ((code) => highlightBlock(code, language, theme));
}
