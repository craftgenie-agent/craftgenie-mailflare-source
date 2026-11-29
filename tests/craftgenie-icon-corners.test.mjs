// CraftGenie fork: the shipped CraftGenie icons have rounded, transparent corners, so the
// square brand artwork doesn't show as a hard-edged tile in the sidebar, login and setup
// headers, the favicon or the installed app (craftgenie/branding/generate-icons.py).
import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import sharp from "sharp";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

for (const size of [48, 96, 192, 512]) {
	test(`icon-${size}.png: transparent corners, opaque centre and edge midpoints`, async () => {
		const { data, info } = await sharp(join(root, "public", "craftgenie", `icon-${size}.png`))
			.ensureAlpha().raw().toBuffer({ resolveWithObject: true });
		assert.equal(info.width, size);
		const alpha = (x, y) => data[(y * info.width + x) * 4 + 3];
		const last = size - 1;
		for (const [x, y] of [[0, 0], [last, 0], [0, last], [last, last]]) assert.equal(alpha(x, y), 0, `corner ${x},${y}`);
		const mid = Math.floor(size / 2);
		for (const [x, y] of [[mid, mid], [mid, 0], [0, mid], [mid, last], [last, mid]]) assert.equal(alpha(x, y), 255, `pixel ${x},${y}`);
	});
}
