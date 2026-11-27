# AGENTS.md

This file applies to the repository root and all subdirectories. Deeper `AGENTS.md` files take precedence.

## Project Overview

`pi-diff-view` is a TypeScript ESM extension for Pi that provides two features:

- Custom diff rendering for the `edit` and `write` tools, including Shiki syntax highlighting, theme colors, contrast protection, and collapsing.
- A `/diff` full-screen viewer for working-tree changes, changes grouped by session turn, and commit history.

The entry point is `index.ts`, referenced by `pi.extensions` in `package.json`. Node.js runs the source directly; there is no compile, bundle, lint, or formatting step.

## Environment and Common Commands

Node.js `>=22.19.0` is required.

```bash
npm ci                         # Install dependencies
npm test                       # Run all node:test tests
node --test tests/render.test.ts
node --test tests/diff-viewer.test.ts
```

Set up visual-check dependencies once:

```bash
python3 -m venv .venv
. .venv/bin/activate
python -m pip install -r requirements-dev.txt
python -m playwright install chromium
```

Visual checks:

```bash
npm run preview                         # Generate and inspect preview/current.png
python3 scripts/preview.py THEME.json   # Use a specific Pi theme
PI_DIFF_VIEWER_PREVIEW=1 npm run preview
npm run shoot                            # Exercise /diff in a real pi/pty session
```

The preview scripts use the real renderer, Python Playwright, Chromium, and `@xterm/xterm`. The default static preview uses the `dark` theme bundled with the pinned Pi development dependency. `shoot` supports Linux/macOS, requires `pi` on PATH, and explicitly loads the current checkout rather than a registered copy. `preview/current.png` is rebuilt by every preview run. Generated PNGs under `preview/` are ignored except for the curated `preview/readme-diff.png` used by the READMEs.

## Module Boundaries

| File | Responsibility |
| --- | --- |
| `index.ts` | Extension entry point; registers tool renderers and `/diff`, and manages the Shiki lifecycle |
| `render.ts` | Shared diff rendering, word-level emphasis, ANSI/width handling, colors, and contrast protection |
| `diff-component.ts` | Connects shared rendering to the Pi TUI and handles collapsing and output padding |
| `syntax.ts` | Shiki initialization, theme/language mapping, caching, and disposal |
| `diff-format.ts` | Conversion between unified diffs and the internal display format, plus folded, changes-only, and full-file views |
| `git.ts` | Git queries, output parsing, and on-demand diff loading |
| `turns.ts` | Extraction of `edit` and `write` changes from session branches |
| `viewer.ts` | `/diff` view state, navigation, search, asynchronous loading, and terminal rendering |
| `scripts/emit-preview.ts` | Invokes the real extension to generate preview frames |
| `scripts/preview.py`, `scripts/shoot.py` | Static previews and real TUI screenshot drivers |

## Modification Guidelines

- Follow the existing style: tab indentation, ESM, explicit `.ts` extensions on relative imports, and the `node:` prefix for Node.js built-ins.
- Keep changes focused. Do not introduce a build system, formatter, or new abstraction layer for a localized fix.
- The extension changes presentation only. Do not change tool execution behavior or results sent to the model.
- `edit` must use the actual `details.diff` from the tool result. Since `write` has no old file content, render an all-additions view on a neutral surface.
- Tool output and `/diff` details must continue to share the same rendering implementation; do not create copies whose styles can drift apart.
- Account for ANSI escapes, wide/CJK characters, long-line wrapping, and narrow terminals in every terminal layout. Never use JavaScript string length as a substitute for visible width.
- Reuse Pi theme colors for addition and deletion backgrounds. Syntax-color adjustments must preserve hue and saturation while maintaining a WCAG 4.5:1 contrast ratio for changed text in both truecolor and ANSI-256 modes.
- Preserve mouse expansion while `write` arguments stream, updates from subsequent deltas, and synchronization with the host's `ctrl+o` state.
- Reuse Shiki across `/new`, `/resume`, and `/fork`; dispose of it only on `quit` or `reload`. Cover initialization/disposal races when changing this lifecycle.
- Asynchronous `/diff` file loads must not let stale requests overwrite a newly selected file. Keep Git parsing compatible with renames, untracked files, binary files, sessions started in subdirectories, and paths containing CJK or whitespace. Use NUL-delimited Git path output; never render binary or truncated content as complete text.
- Keep `README.md` and `README.zh-CN.md` synchronized when user-visible behavior or keybindings change. Keep code comments concise and in English, consistent with the existing source. Keep release versions and `CHANGELOG.md` entries aligned.

## Verification Requirements

- Run at least `npm test` for code changes. Prefer targeted tests for pure logic such as parsing, format conversion, and state transitions rather than relying only on screenshots.
- For rendering or style changes, run `npm run preview` and actually inspect `preview/current.png`; repeat with relevant themes when necessary.
- For `/diff` layout changes, use `PI_DIFF_VIEWER_PREVIEW=1 npm run preview`. For navigation, search, or asynchronous interaction changes, also run `npm run shoot` or add automated tests that reproduce the interaction.
- Tests must cover the actual risks, such as narrow widths, CJK text, ANSI-256, streaming updates, or races. Do not delete assertions or weaken essential constraints to make tests pass.
- If Playwright, Chromium, or `pi` is unavailable, explicitly report which visual or live checks were not run; never claim they were verified.
