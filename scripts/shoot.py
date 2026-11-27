#!/usr/bin/env python3
"""Screenshot the /diff viewer by driving a real pi TUI through a pty.

Each step sends tig/vim-style keys, waits until the expected content actually
appears on screen, then renders the cumulative terminal stream through xterm.js
and saves a PNG. Exit code is non-zero if any step's needles are missing.

Usage:
    python3 scripts/shoot.py                  # auto-created demo repo in the system temp directory
    python3 scripts/shoot.py /path/to/repo    # any working tree
    python3 scripts/shoot.py --cols 110 --rows 32 -o preview

Requires the pi binary on PATH, system python3 + Playwright, and this package's
node_modules (@xterm/xterm) — same environment scripts/preview.py uses.
"""

import argparse
import os
import pty
import re
import select
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[1]
XTERM = ROOT / "node_modules" / "@xterm" / "xterm"
DEFAULT_DEMO = Path(tempfile.gettempdir()) / "pi-diff-view-demo"

# (name, keys as separate writes, needles that must appear in the frame)
STEPS = [
    ("1-list", [b"/diff\r"], ["All Changes"]),
    ("2-detail", [b"d"], ["diff "]),
    ("3-next-change", [b"n"], []),
    ("4-changes-only", [b"f"], ["changes only"]),
    ("5-full-file", [b"f"], ["full file"]),
    # d leaves the detail view for the list; two tabs land on the commit tree.
    ("6-commit-tree", [b"d", b"\t", b"\t"], ["Commit Tree", "working copy"]),
    ("7-commit-files", [b"j", b"\r"], ["greet.ts", "notes.md"]),
]


def ensure_demo(repo: Path) -> None:
    """Create a small demo working tree: one commit plus staged/unstaged/untracked changes."""
    if (repo / ".git").exists():
        return
    shutil.rmtree(repo, ignore_errors=True)
    repo.mkdir(parents=True)
    run = lambda *cmd: subprocess.run(  # noqa: E731
        ["git", "-c", "user.name=Developer", "-c", "user.email=dev@example.com", *cmd],
        cwd=repo, check=True, capture_output=True,
    )
    (repo / "greet.ts").write_text(
        'import { readFile } from "node:fs";\n\n'
        'export function greet(name: string) {\n  console.log("Hello, " + name);\n  return true;\n}\n'
    )
    (repo / "notes.md").write_text("# Demo\n\nold notes\n")
    run("init", "-q")
    run("add", "-A")
    run("commit", "-qm", "initial: greet module")
    (repo / "greet.ts").write_text(
        'import { readFile } from "node:fs";\n\n'
        "export function greet(name: string) {\n"
        "  if (!name) {\n    throw new Error(\"name is required\");\n  }\n"
        "  console.log(`Hello, ${name}!`);\n  return true;\n}\n"
    )
    (repo / "notes.md").unlink()
    (repo / "config.py").write_text(
        'DEFAULT_RETRIES = 3\n\n\ndef connect(url: str):\n    if not url.startswith(("http://", "https://")):\n'
        '        raise ValueError("url must be absolute")\n    return build_session(DEFAULT_RETRIES)\n'
    )


def read_for(fd: int, seconds: float) -> bytes:
    out = b""
    deadline = time.time() + seconds
    while time.time() < deadline:
        ready, _, _ = select.select([fd], [], [], 0.2)
        if ready:
            try:
                chunk = os.read(fd, 65536)
            except OSError:
                break
            if not chunk:
                break
            out += chunk
    return out


def plain(data: bytes) -> str:
    text = data.decode("utf8", "replace")
    text = re.sub(r"\x1b\][^\x07]*\x07", "", text)
    return re.sub(r"\x1b\[[0-9;?]*[a-zA-Z]", "", text)


def shoot(repo: Path, out_dir: Path, cols: int, rows: int) -> int:
    pid, fd = pty.fork()
    if pid == 0:
        os.chdir(repo)
        os.environ.update(TERM="xterm-256color", LINES=str(rows), COLUMNS=str(cols))
        os.execvp(
            "pi",
            ["pi", "--no-session", "--no-extensions", "--extension", str(ROOT / "index.ts")],
        )
    time.sleep(7)
    cumulative = read_for(fd, 4)

    ok_all = True
    try:
        captures: list[tuple[str, bytes]] = []
        for name, keys, needles in STEPS:
            for key in keys:
                os.write(fd, key)
                time.sleep(0.4)
            frame = read_for(fd, 2)
            retries = 0
            while needles and not all(n in plain(frame) for n in needles) and retries < 3:
                frame += read_for(fd, 2)
                retries += 1
            cumulative += frame
            captured = plain(frame) + plain(cumulative[-4000:])
            missing = [n for n in needles if n not in captured]
            if missing:
                print(f"STEP {name}: MISSING {missing}", file=sys.stderr)
                ok_all = False
            captures.append((name, bytes(cumulative)))
    finally:
        for key in (b"\x1bq", b"\x03"):
            try:
                os.write(fd, key)
            except OSError:
                break
            time.sleep(1)
            read_for(fd, 2)
        try:
            os.close(fd)
        except OSError:
            pass
        os.waitpid(pid, 0)

    out_dir.mkdir(parents=True, exist_ok=True)
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(headless=True)
        try:
            page = browser.new_page(
                viewport={"width": cols * 15 + 28, "height": rows * 19 + 28},
                device_scale_factor=2,
            )
            for name, data in captures:
                page.set_content('<html><body><div id="preview"><div id="terminal"></div></div></body></html>')
                page.add_style_tag(path=str(XTERM / "css" / "xterm.css"))
                page.add_style_tag(
                    content="body { margin: 0; background: #1b1f27; } #preview { display: inline-block; padding: 14px; }"
                )
                page.add_script_tag(path=str(XTERM / "lib" / "xterm.js"))
                page.evaluate(
                    """([data, cols, rows]) => {
                        const terminal = new Terminal({
                            cols, rows, convertEol: false, cursorBlink: false, disableStdin: true,
                            drawBoldTextInBrightColors: false,
                            fontFamily: 'DejaVu Sans Mono, Noto Sans Mono CJK SC, monospace',
                            fontSize: 13, lineHeight: 1.2, scrollback: 0,
                            theme: { background: '#1b1f27', foreground: '#abb2bf' },
                        });
                        terminal.open(document.getElementById('terminal'));
                        window.done = false;
                        terminal.write(data, () => { window.done = true; });
                    }""",
                    [data.decode("utf8", "replace"), cols, rows],
                )
                page.wait_for_function("window.done === true")
                page.wait_for_timeout(150)
                out = out_dir / f"diff-viewer-{name}.png"
                page.locator("#preview").screenshot(path=str(out))
                print(f"wrote {out}")
        finally:
            browser.close()
    return 0 if ok_all else 1


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("repo", nargs="?", type=Path, default=DEFAULT_DEMO, help="working tree to inspect (default: demo repo)")
    parser.add_argument("-o", "--out", type=Path, default=ROOT / "preview", help="output directory for PNGs")
    parser.add_argument("--cols", type=int, default=115, help="terminal columns")
    parser.add_argument("--rows", type=int, default=32, help="terminal rows")
    args = parser.parse_args()

    if args.repo == DEFAULT_DEMO:
        ensure_demo(DEFAULT_DEMO)
    elif not (args.repo / ".git").exists():
        parser.error(f"{args.repo} is not a git repository")
    return shoot(args.repo, args.out, args.cols, args.rows)


if __name__ == "__main__":
    sys.exit(main())
