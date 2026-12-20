import { describe, expect, test } from "bun:test";
import { unicodeCompactionGlyphs } from "../src/theme/compaction-symbols";

/**
 * Unicode 11 East Asian Wide / Emoji_Presentation ranges used by xterm.js's
 * `@xterm/addon-unicode11` width provider for our compaction glyphs (#22804).
 * Post-Unicode-11 pictographs like U+1FAE8 (🫨), U+1F90C (🤌), and U+1FAB6 (🪶)
 * fall outside these ranges and measure width 1 in xterm.js while Bun measures 2.
 */
function isUnicode11Wide(cp: number): boolean {
	return (
		(cp >= 0x1f300 && cp <= 0x1f64f) ||
		(cp >= 0x1f680 && cp <= 0x1f6c5) ||
		(cp >= 0x1f910 && cp <= 0x1f93e) ||
		(cp >= 0x1f940 && cp <= 0x1f970) ||
		(cp >= 0x1f973 && cp <= 0x1f976) ||
		(cp >= 0x1f97a && cp <= 0x1f9a2) ||
		(cp >= 0x1f9b0 && cp <= 0x1f9b9) ||
		(cp >= 0x1f9c0 && cp <= 0x1f9c2) ||
		(cp >= 0x1f9d0 && cp <= 0x1f9ff)
	);
}

describe("unicodeCompactionGlyphs width agreement (#22804)", () => {
	test("every two-cell compaction glyph is wide in Unicode 11 so xterm.js matches Bun.stringWidth", () => {
		for (const [key, glyph] of Object.entries(unicodeCompactionGlyphs)) {
			const bunWidth = Bun.stringWidth(glyph);
			const cp = glyph.codePointAt(0)!;
			const xterm11Width = isUnicode11Wide(cp) ? 2 : 1;
			expect({ key, glyph, bunWidth, xterm11Width }).toEqual({
				key,
				glyph,
				bunWidth,
				xterm11Width: bunWidth,
			});
		}
	});
});
