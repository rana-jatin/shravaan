"""Draws the mobile app's icons into mobile/public from one set of shapes.

    python mobile/scripts/make-icons.py      (from the repo root; needs Pillow)

The SVG and every PNG come from the geometry below, so changing the mark means
editing it here and re-running, never hand-editing what this writes.

Why so many files for one mark:

  favicon.ico       Browsers and tools that ignore <link rel="icon"> still ask
                    for /favicon.ico by name. Without it the dev server answers
                    404 on every page load, which is the console error that
                    prompted this script.
  favicon.svg       The crisp one, for browsers that read the <link>.
  apple-touch-icon  iOS will not use an SVG or the manifest for a home-screen
                    icon. Full-bleed, because iOS rounds the corners itself.
  icon-192/512      The manifest's ordinary icons. Chrome wants both sizes
                    before it offers to install the app on a phone.
  icon-maskable     Android crops a maskable icon to whatever shape the
                    launcher likes, so it is full-bleed and the mark has to fit
                    the safe zone: a centred circle 80% of the width across.
"""

from pathlib import Path

from PIL import Image, ImageDraw

OUT = Path(__file__).resolve().parent.parent / "public"

# The app's own colours, from mobile/src/theme/theme.ts: the accent teal as the
# tile, and the page's cream background as the mark. Inverted from the app
# itself on purpose — a cream tile with teal bars all but disappears on a light
# launcher wallpaper, and a home-screen icon has to be found before it is read.
BG = "#2f7a6f"
ACCENT = "#f6f4ef"

SIZE = 512
CORNER = 112  # rounded-square corner on the icons that are not cropped by the OS


def level(width: int, pitch: int, heights: tuple[int, ...]) -> list[tuple[float, ...]]:
    """A voice level of round-capped bars, centred: (x, y, w, h) on a 512 grid."""
    mid = (len(heights) - 1) / 2
    return [
        (SIZE / 2 + (i - mid) * pitch - width / 2, (SIZE - h) / 2, width, h)
        for i, h in enumerate(heights)
    ]


# The mark on the app icons, which are never drawn smaller than 180px.
BARS = level(48, 76, (128, 224, 320, 224, 128))

# The mark on the favicons. Five bars at 16px are 1.5px wide with sub-pixel
# gaps, and they rendered as one blue smudge. Three bars, every edge on a
# multiple of 32 (one pixel at 16px), stay three bars in a browser tab.
SMALL_BARS = level(64, 128, (192, 320, 192))

# Drawn this many times larger and scaled down, because Pillow does not
# antialias shapes and a 16px favicon is mostly edges.
SUPERSAMPLE = 8


def check_safe_zone() -> None:
    """The maskable icon reuses the app-icon bars, so they must survive the crop."""
    c = SIZE / 2
    for x, y, w, h in BARS:
        # A bar is a stadium; its farthest points from the centre are the
        # centres of its end caps, plus the cap radius.
        r = w / 2
        for cy in (y + r, y + h - r):
            d = ((x + r - c) ** 2 + (cy - c) ** 2) ** 0.5 + r
            assert d <= 0.4 * SIZE, f"bar at x={x} leaves the maskable safe zone"


def svg(bars_at: list[tuple[float, ...]]) -> str:
    bars = "\n".join(
        f'    <rect x="{x:g}" y="{y:g}" width="{w:g}" height="{h:g}" rx="{w / 2:g}" />'
        for x, y, w, h in bars_at
    )
    return (
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {SIZE} {SIZE}">\n'
        f'  <rect width="{SIZE}" height="{SIZE}" rx="{CORNER}" fill="{BG}" />\n'
        f'  <g fill="{ACCENT}">\n{bars}\n  </g>\n</svg>\n'
    )


def png(px: int, rounded: bool, bars_at: list[tuple[float, ...]] = BARS) -> Image.Image:
    k = px * SUPERSAMPLE / SIZE
    big = px * SUPERSAMPLE
    im = Image.new("RGBA", (big, big), (0, 0, 0, 0))
    d = ImageDraw.Draw(im)
    d.rounded_rectangle((0, 0, big - 1, big - 1), CORNER * k if rounded else 0, fill=BG)
    for x, y, w, h in bars_at:
        d.rounded_rectangle(
            (x * k, y * k, (x + w) * k - 1, (y + h) * k - 1), w / 2 * k, fill=ACCENT
        )
    im = im.resize((px, px), Image.Resampling.LANCZOS)
    # A full-bleed icon has no transparent pixel to keep, and iOS paints any
    # alpha it finds black.
    return im if rounded else im.convert("RGB")


def main() -> None:
    check_safe_zone()
    OUT.mkdir(exist_ok=True)
    (OUT / "favicon.svg").write_text(svg(SMALL_BARS), encoding="utf-8", newline="\n")
    png(256, rounded=True, bars_at=SMALL_BARS).save(
        OUT / "favicon.ico", sizes=[(16, 16), (32, 32), (48, 48)]
    )
    png(180, rounded=False).save(OUT / "apple-touch-icon.png", optimize=True)
    png(192, rounded=True).save(OUT / "icon-192.png", optimize=True)
    png(512, rounded=True).save(OUT / "icon-512.png", optimize=True)
    png(512, rounded=False).save(OUT / "icon-maskable-512.png", optimize=True)
    print(f"wrote 6 icons to {OUT}")


if __name__ == "__main__":
    main()
