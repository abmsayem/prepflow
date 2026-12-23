# Icons

`icon.png` (1024×1024 source), PNG sizes and `icon.ico` are generated.
macOS requires an `.icns` bundle, which PIL cannot write — generate the
full set from the source square before building installers:

    cargo tauri icon icons/icon.png

That command regenerates every platform icon (including `icon.icns`)
from the source. The icons are original artwork created for this project
(gradient mark + microphone glyph) — no third-party assets.
