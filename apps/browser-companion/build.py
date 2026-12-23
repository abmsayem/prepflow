#!/usr/bin/env python3
"""Build the PrepFlow browser companion single-file HTML from src/ parts."""
import hashlib
import pathlib

ROOT = pathlib.Path(__file__).resolve().parent / "src"
OUT = pathlib.Path(__file__).resolve().parent / "dist" / "prepflow-browser-companion.html"

PARTS = [
    "00-head.html", "10-body.html",
    "20-core.js", "21-text.js", "22-vocab.js", "23-ai.js", "24-license.js",
    "25-engine.js", "25b-wasm.js", "26-widget.js", "27-pages-main.js", "28-pages-history.js",
    "29-pages-vocab.js", "30-pages-admin.js", "31-onboarding.js", "32-diagnostics.js",
]


def main():
    chunks = []
    for name in PARTS:
        text = (ROOT / name).read_text(encoding="utf-8").rstrip("\n")
        if name.endswith(".js"):
            chunks.append(f"<script>\n/* ======== {name} ======== */\n{text}\n</script>")
        else:
            chunks.append(text)
    chunks.append("</body>\n</html>")
    html = "\n".join(chunks) + "\n"
    for name in PARTS:
        if name.endswith(".js"):
            body = (ROOT / name).read_text(encoding="utf-8")
            assert "</scr" + "ipt" not in body, name
    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_text(html, encoding="utf-8")
    print(f"wrote {OUT} ({len(html.encode()):,} bytes)")


if __name__ == "__main__":
    main()
