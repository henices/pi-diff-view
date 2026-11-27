#!/usr/bin/env python3
"""Render the real extension output through xterm.js and capture a PNG."""

import json
from pathlib import Path
import subprocess
import sys

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / "preview" / "current.png"
XTERM = ROOT / "node_modules" / "@xterm" / "xterm"


def main() -> None:
    command = ["node", str(ROOT / "scripts" / "emit-preview.ts")]
    if len(sys.argv) > 1:
        command.append(str(Path(sys.argv[1]).resolve()))
    completed = subprocess.run(command, cwd=ROOT, check=False, capture_output=True, text=True)
    if completed.returncode != 0:
        sys.stderr.write(completed.stderr)
        raise SystemExit(completed.returncode)
    payload = json.loads(completed.stdout)

    OUT.parent.mkdir(parents=True, exist_ok=True)
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(headless=True)
        try:
            page = browser.new_page(viewport={"width": 1400, "height": 1000}, device_scale_factor=1)
            page.set_content('<html><body><div id="preview"><div id="terminal"></div></div></body></html>')
            page.add_style_tag(path=str(XTERM / "css" / "xterm.css"))
            page.add_style_tag(
                content="""
                body { margin: 0; background: %s; }
                #preview { display: inline-block; padding: 16px; }
                """ % payload["background"]
            )
            page.add_script_tag(path=str(XTERM / "lib" / "xterm.js"))
            page.evaluate(
                """payload => {
                    const terminal = new Terminal({
                        allowTransparency: false,
                        cols: payload.cols,
                        rows: payload.rows,
                        convertEol: true,
                        cursorBlink: false,
                        disableStdin: true,
                        drawBoldTextInBrightColors: false,
                        fontFamily: 'DejaVu Sans Mono, Noto Sans Mono CJK SC, monospace',
                        fontSize: 14,
                        lineHeight: 1.25,
                        scrollback: 0,
                        theme: { background: payload.background, foreground: payload.foreground },
                    });
                    terminal.open(document.getElementById('terminal'));
                    terminal.write(payload.ansi + '\\x1b[?25l', () => { window.previewDone = true; });
                }""",
                payload,
            )
            page.wait_for_function("window.previewDone === true")
            page.evaluate("document.fonts.ready")
            page.wait_for_timeout(100)
            page.locator("#preview").screenshot(path=str(OUT))
        finally:
            browser.close()

    print(f"{OUT} ({payload['theme']}, {payload['cols']} columns)")


if __name__ == "__main__":
    main()
