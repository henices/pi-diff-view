# pi-diff-view

**English** | [简体中文](README.zh-CN.md)

Shiki-powered unified diffs for Pi's `edit` and `write` tools, plus an interactive `/diff` viewer for working-tree changes, session turns, and commit history.

![Interactive /diff detail view](preview/readme-diff.png)

## Features

### Tool rendering

- Accurate `+N -N` statistics, compact line-number gutters, full-width addition/deletion surfaces, and aligned wrapped lines.
- Shiki highlighting for context and added lines, with per-token WCAG 4.5:1 contrast protection in truecolor and ANSI-256 modes.
- Pi theme backgrounds and syntax-color fallback for custom or unmapped themes; no fixed GitHub Dark fallback.
- Bold word-level emphasis for paired one-line replacements without introducing another background color.
- Collapsed output for large diffs, using Pi's configured `app.tools.expand` keybinding.
- Mouse expansion while `write` arguments stream, including subsequent content deltas and synchronization with the host expansion state.

The extension changes presentation only. It does not replace tool execution or alter results sent to the model. `edit` uses the tool result's real diff; `write` renders its content as an all-additions preview on a neutral surface.

### Interactive `/diff` viewer

Run `/diff` in Pi's TUI and use `←`/`→` or `Tab` to switch between:

- **All Changes**: staged, unstaged, and untracked working-tree files.
- **Per Turn**: `edit` and `write` changes grouped by session turn. Changes made by other tools, such as `bash`, are not tracked.
- **Commit Tree**: a working-copy entry followed by up to 500 commits.

keyboard shortcuts (tig style):

| Key | Action |
| --- | --- |
| `↑`/`↓`, `k`/`j` | Move the selection or cursor |
| `space`/`b`, `PgUp`/`PgDn`, `ctrl+f`/`ctrl+b`, `ctrl+u`/`ctrl+d` | Page or half-page movement |
| `g` / `G` | Go to the first / last row |
| `Enter` | Open the selected item |
| `d` / `q` | Open a diff directly; return from details to the list |
| `n` / `p` | Jump to the next / previous change, or search match |
| `←` / `→` | Switch files in the detail view |
| `F` | Cycle full diff → changes only → full file |
| `ctrl+o` | Fold or expand context in full-diff mode |
| `/` | Search file contents, turn/commit titles, or the current detail view |
| `Esc` | Clear search, go back, or exit from the root list |

The detail view reuses the tool renderer, including theme colors, Shiki highlighting, word emphasis, and full-width backgrounds.

Only Git repositories provide All Changes and Commit Tree data; Per Turn remains available elsewhere. Merge commits may have no textual diff. Binary and oversized files show an explanatory note instead of raw bytes or truncated text. The full-file view is limited to 20,000 source lines. Untracked files, and files in repositories without a HEAD, have a 2 MiB preview limit.

Per-Turn full-file mode reads the current disk contents. If a later turn modified the same file, historical change markers may no longer align. The viewer intentionally has no review-comment or send-to-agent features.

## Requirements

- Node.js `>=22.19.0`
- Pi with extension support
- Git for working-tree and commit views
- A terminal supporting Unicode and ANSI colors; truecolor provides the full theme palette

## Installation

### As a Pi Git package

Install the `v0.2.0` release directly from GitHub:

```bash
pi install git:github.com/henices/pi-diff-view@v0.2.0
```

### From a source checkout

```bash
git clone https://github.com/henices/pi-diff-view.git
cd pi-diff-view
npm ci
pi -e ./index.ts
```

To auto-discover this checkout from your user extension directory:

```bash
mkdir -p "$HOME/.pi/agent/extensions"
ln -s "$PWD" "$HOME/.pi/agent/extensions/pi-diff-view"
```

Local source checkouts must run `npm ci` themselves because Pi does not install dependencies for local packages.

## Development

```bash
npm ci
npm test
node --test tests/render.test.ts
node --test tests/diff-viewer.test.ts
```

See [CONTRIBUTING.md](CONTRIBUTING.md) for contribution guidelines and [AGENTS.md](AGENTS.md) for module boundaries and rendering invariants.

### Static previews

The preview drivers require Python 3, Playwright, and Chromium. Set them up in a local virtual environment:

```bash
python3 -m venv .venv
. .venv/bin/activate
python -m pip install -r requirements-dev.txt
python -m playwright install chromium
```

Generate and inspect `preview/current.png` after style changes:

```bash
npm run preview
python3 scripts/preview.py /path/to/theme.json
PI_DIFF_VIEWER_PREVIEW=1 npm run preview
```

The default preview uses the `dark` theme shipped with the pinned Pi development dependency. A custom Pi theme JSON can be supplied as the first argument. `preview/current.png` is generated output and is intentionally ignored by Git.

### Live TUI screenshots

The live driver supports Linux and macOS. It requires `pi` on PATH and the Python preview dependencies above:

```bash
npm run shoot
python3 scripts/shoot.py /path/to/repo
python3 scripts/shoot.py --cols 110 --rows 32 -o /tmp/pi-diff-view-screenshots
```

The script creates a demo repository in the system temporary directory when no repository is supplied. It explicitly disables other extensions and loads this checkout's `index.ts`, then drives `/diff` through a pty, validates each frame, and writes `diff-viewer-*.png` through xterm.js.

### Release checks

```bash
npm test
```

Keep `package.json` and [CHANGELOG.md](CHANGELOG.md) versions aligned. Pi reads the changelog after package updates.

## Acknowledgments

- The tool layout is inspired by [pi-diff](https://github.com/buddingnewinsights/pi-diff)'s [unified view](https://github.com/buddingnewinsights/pi-diff/raw/main/media/unified.png).
- `/diff` interactions draw on Google Antigravity CLI's `/diff` and tig's keyboard conventions.
