/**
 * frosty.omp fork identity and version.
 *
 * Kept separate from upstream `VERSION` (`19.8.4`) so:
 * - the staged `pi_natives` Rust addon release stamp stays matched,
 * - upstream snapshot/corpus tests keep observing upstream version strings, and
 * - merging `upstream/main` stays conflict-free.
 */

export const FROSTY_NAME = "frosty.omp";
export const FROSTY_VERSION = "0.14.0";

/** True when launched as `frosty.omp` (set by `scripts/frosty-omp`). */
export function isFrostyBrand(): boolean {
	return process.env.FROSTY_OMP === "1";
}

export function displayAppName(upstreamName: string): string {
	return isFrostyBrand() ? FROSTY_NAME : upstreamName;
}

export function displayVersion(upstreamVersion: string): string {
	return isFrostyBrand() ? FROSTY_VERSION : upstreamVersion;
}

/** Welcome subtitle: clearly shows frosty.omp's own version while crediting the omp base. */
export function displayWelcomeVersion(upstreamVersion: string): string {
	return isFrostyBrand() ? `${FROSTY_NAME} v${FROSTY_VERSION} (omp ${upstreamVersion})` : `v${upstreamVersion}`;
}
