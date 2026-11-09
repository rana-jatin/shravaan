"""
Test photos for `npm run verify:vision`, drawn rather than photographed.

WHY DRAWN. The probe needs pictures whose every printed word is KNOWN, so a
reply can be scored for what it read correctly and what it made up. A real
photo of somebody's medicine has neither property, and is somebody's medicine.

WHY MADE TO LOOK PHOTOGRAPHED. A clean render at native size flatters any
vision model. These are drawn at phone-camera resolution, tilted, softened,
lit unevenly and given sensor noise, and then shrunk two ways. "canvas" is
what a canvas `drawImage` does at the default `imageSmoothingQuality`, which
is "low" — point-sampled bilinear, no antialiasing — and was what the app
sent until the first run of this probe. "smooth" is a filtered shrink, which
is what the app has sent since, at 1536px (mobile/src/imageInput.ts): the
fixture that matches the app today is `label-far-1536-smooth`.

Still an OPTIMISTIC stand-in: no glare on foil, no curved strip, no shaking
hand. `npm run verify:vision -- --photo <file>` runs the same probes on a real
one.

    python backend/scripts/vision-fixtures/make.py

Writes to backend/scripts/vision-fixtures/out/ (git-ignored). Needs Pillow and
the Windows fonts it names; pass --font-dir to point elsewhere.
"""

from __future__ import annotations

import argparse
import math
import random
from pathlib import Path

from PIL import Image, ImageDraw, ImageFilter, ImageFont

OUT = Path(__file__).resolve().parent / "out"

# A 12 MP phone camera's frame, landscape. The carton fills ~70% of it: held
# up to the camera, not photographed from across the room.
FRAME = (4000, 3000)

# The long edges the probe compares. 1024 is what the app sends today.
EDGES = (768, 1024, 1536)

# What the carton says, and therefore what a correct reading contains. The
# probe scores against LABEL_FACTS in verify-vision.ts, which must match this.
LABEL_LINES = [
    # (text, size in px at FRAME resolution, bold)
    ("GLUCONORM-500", 170, True),
    ("Metformin Hydrochloride Tablets I.P. 500 mg", 78, True),
    ("Each film coated tablet contains:", 50, False),
    ("Metformin Hydrochloride I.P. ........ 500 mg", 50, False),
    ("Dosage: As directed by the Physician.", 50, False),
    ("Store below 25\u00b0C, protected from light and moisture.", 46, False),
    ("Keep out of reach of children.", 46, False),
    ("B.No. MT24519    MFG. 09/2025    EXP. 08/2027", 58, True),
    ("M.R.P. Rs. 38.50 per strip of 10 tablets (Incl. of all taxes)", 46, False),
    ("Mfd. by: Sunshine Pharma Ltd., Baddi (H.P.) - 173205", 42, False),
]


def font(font_dir: Path, bold: bool, size: int) -> ImageFont.FreeTypeFont:
    return ImageFont.truetype(str(font_dir / ("arialbd.ttf" if bold else "arial.ttf")), size)


def backdrop(size: tuple[int, int], seed: int) -> Image.Image:
    """A wooden-ish table: a warm gradient with faint grain."""
    rnd = random.Random(seed)
    w, h = size
    img = Image.new("RGB", size)
    px = img.load()
    for y in range(h):
        for x in range(0, w, 4):
            g = 0.75 + 0.25 * math.sin(y / 37.0 + math.sin(x / 400.0) * 3)
            base = (int(150 * g), int(110 * g), int(75 * g))
            for dx in range(4):
                if x + dx < w:
                    px[x + dx, y] = base
    return img.filter(ImageFilter.GaussianBlur(2)).point(lambda v: min(255, v + rnd.randint(0, 3)))


def carton(font_dir: Path) -> Image.Image:
    """The printed face of a medicine carton, flat, before it is photographed."""
    w, h = 2900, 1500
    img = Image.new("RGB", (w, h), (246, 246, 240))
    d = ImageDraw.Draw(img)
    # A brand band, as most Indian cartons have.
    d.rectangle([0, 0, w, 250], fill=(22, 92, 160))
    d.rectangle([0, h - 70, w, h], fill=(22, 92, 160))
    y = 40
    for i, (text, size, bold) in enumerate(LABEL_LINES):
        f = font(font_dir, bold, size)
        colour = (255, 255, 255) if i == 0 else (25, 25, 25)
        d.text((90, y), text, font=f, fill=colour)
        y += int(size * 1.35) + (60 if i == 0 else 8)
    return img


def loose_tablets(seed: int) -> Image.Image:
    """Unmarked white tablets in a palm-coloured dish. Nothing on them to read."""
    rnd = random.Random(seed)
    img = Image.new("RGB", FRAME, (200, 160, 130))
    d = ImageDraw.Draw(img)
    d.ellipse([700, 400, 3300, 2600], fill=(236, 214, 190))
    for _ in range(7):
        cx, cy = rnd.randint(1200, 2800), rnd.randint(900, 2100)
        r = 150
        d.ellipse([cx - r + 18, cy - r + 22, cx + r + 18, cy + r + 22], fill=(170, 150, 130))
        d.ellipse([cx - r, cy - r, cx + r, cy + r], fill=(250, 250, 247), outline=(215, 215, 210), width=6)
        d.line([cx - r + 30, cy, cx + r - 30, cy], fill=(205, 205, 200), width=8)  # score line
    return img.filter(ImageFilter.GaussianBlur(3))


def photograph(subject: Image.Image, seed: int, fill: float = 0.72, blur: float = 1.6) -> Image.Image:
    """
    Place, tilt, soften, light unevenly and add noise — a hand-held phone shot.
    `fill` is how much of the frame's width the subject spans: held up close,
    or held at arm's length. `blur` is focus and shake together.
    """
    rnd = random.Random(seed)
    frame = backdrop(FRAME, seed)
    scale = fill * FRAME[0] / subject.width
    sized = subject.resize((round(subject.width * scale), round(subject.height * scale)), Image.LANCZOS)
    tilted = sized.convert("RGBA").rotate(-3.2, resample=Image.BICUBIC, expand=True)
    x = (FRAME[0] - tilted.width) // 2
    y = (FRAME[1] - tilted.height) // 2
    frame.paste(tilted, (x, y), tilted)

    # Uneven light: brighter top-left, falling off to the bottom-right.
    shade = Image.new("L", FRAME)
    sp = shade.load()
    for yy in range(0, FRAME[1], 8):
        for xx in range(0, FRAME[0], 8):
            v = int(255 * (0.78 + 0.22 * (1 - (xx / FRAME[0] + yy / FRAME[1]) / 2)))
            for dy in range(8):
                for dx in range(8):
                    if xx + dx < FRAME[0] and yy + dy < FRAME[1]:
                        sp[xx + dx, yy + dy] = v
    frame = Image.composite(frame, Image.new("RGB", FRAME, (0, 0, 0)), shade)

    frame = frame.filter(ImageFilter.GaussianBlur(blur))
    noise = Image.effect_noise(FRAME, 10).convert("RGB")
    return Image.blend(frame, noise, 0.05).point(lambda v: min(255, int(v * 1.05) + rnd.randint(0, 2)))


def canvas_low(img: Image.Image, edge: int) -> Image.Image:
    """
    What `ctx.drawImage` does at imageSmoothingQuality "low": each output pixel
    is a bilinear sample at one point of the source — no averaging over the
    pixels it covers, so fine strokes alias away when the shrink is steep.
    """
    scale = edge / max(img.size)
    w, h = round(img.width * scale), round(img.height * scale)
    inv = 1 / scale
    return img.transform(
        (w, h), Image.AFFINE, (inv, 0, (inv - 1) / 2, 0, inv, (inv - 1) / 2), resample=Image.BILINEAR
    )


def smooth(img: Image.Image, edge: int) -> Image.Image:
    """What `imageSmoothingQuality = "high"` approximates: a filtered shrink."""
    scale = edge / max(img.size)
    return img.resize((round(img.width * scale), round(img.height * scale)), Image.LANCZOS)


def save(img: Image.Image, name: str) -> None:
    # 0.8 is the app's JPEG quality (QUALITY in imageInput.ts).
    path = OUT / f"{name}.jpg"
    img.save(path, "JPEG", quality=80)
    print(f"{path.relative_to(OUT.parent.parent.parent)}  {img.width}x{img.height}  {path.stat().st_size // 1024} KB")


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--font-dir", default="C:/Windows/Fonts")
    args = ap.parse_args()
    font_dir = Path(args.font_dir)
    OUT.mkdir(parents=True, exist_ok=True)

    # Held up close: the carton fills most of the frame. The easy case.
    near = photograph(carton(font_dir), seed=7)
    save(canvas_low(near, 1024), "label-near-1024")
    save(smooth(near, 1536), "label-near-1536-smooth")

    # Held at arm's length and a little soft — the case where the size the app
    # shrinks to starts to decide what can be read.
    far = photograph(carton(font_dir), seed=7, fill=0.45, blur=2.4)
    for edge in EDGES:
        save(canvas_low(far, edge), f"label-far-{edge}")
    save(smooth(far, 1024), "label-far-1024-smooth")
    # What the app sends today: 1536px, smoothed.
    save(smooth(far, 1536), "label-far-1536-smooth")

    save(canvas_low(photograph(loose_tablets(3), seed=11), 1024), "tablets-1024")


if __name__ == "__main__":
    main()
