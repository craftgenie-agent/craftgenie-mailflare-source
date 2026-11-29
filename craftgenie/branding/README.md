# CraftGenie Mail branding

The default name and icon of a CraftGenie instance (`CG_BRANDING=craftgenie`, see `FORK.md`, "Our changes"). An admin's own name and icon on Admin → Branding still win.

| File | What |
|---|---|
| `brand.json` | App name and PWA short name (read by `src/lib/branding/craftgenie.ts`), and `iconCornerRadius`, the icons' corner radius as a fraction of their size (read by `generate-icons.py`) |
| `icon-1024.png` | The icon, copied unchanged from the design system (below) |
| `generate-icons.py` | Writes `public/craftgenie/icon-{48,96,192,512}.png` and `favicon.ico` from it |

## Icon source

- Repository: [craftgenie-agent/craftgenie-design-system](https://github.com/craftgenie-agent/craftgenie-design-system)
- Path: `assets/craftgenie-icon-1024.png` (the app icon `guidelines/brand-app-icon.card.html` uses)
- Commit: `0693187e85504cfe2711062015a44f4b4d7bd056` (2026-11-14)
- SHA-256: `90e90a52fee6db0d9343967a67594b42b0006058a1d97da5616f399d1161ab23`

## Changing the icon

Copy the new 1024 px PNG over `icon-1024.png`, update the source above, then run (Python 3 with Pillow, offline):

```sh
python3 craftgenie/branding/generate-icons.py
```

and commit `icon-1024.png` with the regenerated `public/craftgenie/` files.
