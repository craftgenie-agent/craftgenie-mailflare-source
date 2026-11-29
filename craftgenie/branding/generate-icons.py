#!/usr/bin/env python3
"""Generate CraftGenie Mail's app icons from icon-1024.png.

Writes public/craftgenie/icon-{48,96,192,512}.png and favicon.ico, the files
src/proxy.ts serves in place of upstream's when CG_BRANDING=craftgenie. Needs
only Python 3 and Pillow (Debian/Ubuntu: python3-pil), so it runs offline.

The source artwork is a full square. The icons get rounded, transparent corners
(brand.json "iconCornerRadius", a fraction of the size, about the usual app-icon
radius), so the icon doesn't show as a hard-edged tile next to the app name. None
of them is declared maskable in the manifest, where corners must stay square.

    python3 craftgenie/branding/generate-icons.py
"""
from pathlib import Path

import json

from PIL import Image, ImageDraw

HERE = Path(__file__).resolve().parent
OUT = HERE.parent.parent / "public" / "craftgenie"
PNG_SIZES = (48, 96, 192, 512)
ICO_SIZES = ((16, 16), (32, 32), (48, 48))
SUPERSAMPLE = 4  # draw the mask larger and scale it down: smooth, anti-aliased corners


def rounded(image: Image.Image, size: int, radius: float) -> Image.Image:
	icon = image.resize((size, size), Image.Resampling.LANCZOS)
	big = size * SUPERSAMPLE
	mask = Image.new("L", (big, big), 0)
	ImageDraw.Draw(mask).rounded_rectangle((0, 0, big - 1, big - 1), radius=round(big * radius), fill=255)
	icon.putalpha(mask.resize((size, size), Image.Resampling.LANCZOS))
	return icon


def main() -> None:
	radius = json.loads((HERE / "brand.json").read_text())["iconCornerRadius"]
	source = Image.open(HERE / "icon-1024.png").convert("RGBA")
	OUT.mkdir(parents=True, exist_ok=True)
	for size in PNG_SIZES:
		rounded(source, size, radius).save(OUT / f"icon-{size}.png", optimize=True)
	rounded(source, 256, radius).save(OUT / "favicon.ico", sizes=ICO_SIZES)
	print(f"wrote {len(PNG_SIZES)} PNGs and favicon.ico to {OUT}")


if __name__ == "__main__":
	main()
