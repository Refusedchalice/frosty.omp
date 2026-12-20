/**
 * Bounded terminal dock preview (`col` `omp.dock.preview`): caps mid-turn
 * `pendingShell` and `btwAside` previews in plain terminals while reserving
 * live transcript rows (`reserveMain`) so long outputs never starve streaming
 * agent output (#23340). Full output still lands untouched in the transcript
 * when the turn settles.
 */
import { type Block, defineRolePainter, EMPTY_BLOCK, type Hit } from "@oh-my-pi/pi-tui/term/paint";
import { stack } from "@oh-my-pi/pi-tui/term/painters/layout";
import { truncate } from "@oh-my-pi/pi-tui/text/width";

const MAX_PREVIEW_ROWS = 10;
const MIN_MAIN_ROWS = 6;

function clipHits(hits: readonly Hit[] | undefined, maxRows: number): readonly Hit[] | undefined {
	if (!hits || hits.length === 0 || maxRows <= 0) return undefined;
	const out: Hit[] = [];
	for (const hit of hits) {
		if (hit.row >= maxRows) continue;
		const height = Math.min(hit.height, maxRows - hit.row);
		if (height > 0) out.push(height === hit.height ? hit : { ...hit, height });
	}
	return out.length > 0 ? out : undefined;
}

defineRolePainter("col", "omp.dock.preview", (node, cx): Block => {
	const block = stack(
		node.children().map(child => cx.paint(child, cx.width)),
		0,
	);
	if (block.rows.length === 0) return EMPTY_BLOCK;

	const budget = cx.height === undefined ? MAX_PREVIEW_ROWS : Math.min(MAX_PREVIEW_ROWS, Math.max(0, cx.height));
	if (budget === 0) {
		return { rows: [], fittable: true, reserveMain: MIN_MAIN_ROWS };
	}
	if (block.rows.length <= budget) {
		return { ...block, fittable: true, reserveMain: MIN_MAIN_ROWS };
	}

	const kept = Math.max(0, budget - 1);
	const hidden = block.rows.length - kept;
	const notice = truncate(cx.theme.fg("dim", `… ${hidden} more line${hidden === 1 ? "" : "s"}`), cx.width, "…");
	const rows = kept > 0 ? [...block.rows.slice(0, kept), notice] : [notice];
	const hits = clipHits(block.hits, kept);
	const cursor = block.cursor && block.cursor.row < kept ? block.cursor : undefined;
	return {
		rows,
		...(cursor ? { cursor } : {}),
		...(hits ? { hits } : {}),
		fittable: true,
		reserveMain: MIN_MAIN_ROWS,
	};
});
