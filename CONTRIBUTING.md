# Contributing

Thanks for contributing to pi-diff-view. Keep changes focused and preserve the extension's presentation-only behavior: tool execution and results sent to the model must not change.

## Development setup

Use Node.js 22.19 or newer:

```bash
npm ci
npm test
```

For visual checks, create a Python virtual environment and install the preview dependencies:

```bash
python3 -m venv .venv
. .venv/bin/activate
python -m pip install -r requirements-dev.txt
python -m playwright install chromium
npm run preview
PI_DIFF_VIEWER_PREVIEW=1 npm run preview
```

The live `/diff` screenshot driver supports Linux and macOS and requires `pi` on PATH:

```bash
npm run shoot
```

See `AGENTS.md` for module boundaries and rendering invariants, and `README.md` for user-facing behavior.

## Before submitting a change

- Run `npm test` and add focused regression tests for behavior changes.
- Inspect `preview/current.png` after rendering or style changes; test relevant themes when needed.
- Run the viewer preview for `/diff` layout changes and the live screenshot driver for interaction changes.
- Keep `README.md` and `README.zh-CN.md` synchronized for user-visible behavior or keybinding changes.
- Add a versioned `CHANGELOG.md` entry when preparing a release.
- Do not commit generated preview PNGs, virtual environments, or `node_modules`; only the curated `preview/readme-diff.png` belongs in version control.

Bug reports should include the Pi, Node.js, OS, terminal, and theme versions, plus a minimal reproduction. For `/diff` issues, also include the Git state and whether the affected file is tracked, renamed, binary, or unusually large.
