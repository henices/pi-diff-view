# Changelog

All notable changes to this project will be documented in this file. Version headings follow Pi's package changelog convention so Pi can show relevant entries after an update.

## [0.2.1] - 2026-12-22

### Changed

- Upgraded the Pi development dependencies to 1.11.0.

## [0.2.0] - 2026-12-07

### Fixed

- Loaded Shiki only when a TUI session starts (or when `/diff` is opened). Headless sessions (`pi -p`, `--mode json`, such as subagent children) and RPC sessions no longer pay the ~0.7 s startup and ~85 MiB it costs; if a diff renders before Shiki finishes loading (for example during `/reload` or non-TUI HTML export), it degrades cleanly to an unhighlighted diff without caching or throwing.
- `/diff` no longer hides a text file as "binary file" when its added or removed lines merely mention git's `Binary files ... differ` marker; the marker must stand on its own line with no hunks, as in a real binary diff.

## [0.1.0] - 2026-11-27

### Added

- Unified `edit` and `write` rendering with theme surfaces, full-width backgrounds, word-level emphasis, collapsible output, and streaming `write` expansion.
- Shiki syntax highlighting with Pi theme mappings, scope-color fallback, caching, and WCAG contrast protection in truecolor and ANSI-256 modes.
- Interactive `/diff` viewer with working-tree, per-turn, and commit views; navigation, search, context folding, changes-only mode, and full-file mode.
- Automated unit and real-Git integration tests, static previews, and live TUI screenshot tooling.

### Fixed

- Made source installation and static previews work from a fresh checkout without machine-specific paths.
- Made live screenshots load the current checkout explicitly.
- Prevented untracked binary and oversized files from being rendered as text.
- Preserved Git paths containing whitespace through NUL-delimited status, numstat, and name-status parsing.
