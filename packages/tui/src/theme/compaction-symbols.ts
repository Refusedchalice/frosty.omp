/**
 * Bare Unicode glyphs shared by terminal presets and portable transcript renderers.
 *
 * Every two-cell emoji stays within Unicode 11 wide tables so xterm.js Unicode 11
 * terminals (e.g. Orca) agree with `Bun.stringWidth` on badge cursor columns (#22804).
 */
export const unicodeCompactionGlyphs: Readonly<Record<string, string>> = {
	"icon.compact.snapcompact": "📸",
	"icon.compact.spotlight": "🔦",
	"icon.compact.shake": "📳",
	"icon.compact.smolscan": "🔬",
	"icon.compact.handoff": "🤝",
	"icon.compact.remote": "☁",
	"icon.compact.soft": "🍃",
	"icon.compact.generic": "📦",
	"icon.compact.cold": "❄",
};
