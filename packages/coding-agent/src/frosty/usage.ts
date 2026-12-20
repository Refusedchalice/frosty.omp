/**
 * Pure session token & cost usage aggregation for frosty.omp (`/spend`, `/budget`).
 */

export interface BranchUsageSummary {
	turns: number;
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	totalTokens: number;
	costUsd: number;
	cacheHitRatePct: number;
	avgTokensPerTurn: number;
}

interface UsageLike {
	input?: number;
	output?: number;
	cacheRead?: number;
	cacheWrite?: number;
	totalTokens?: number;
	cost?: {
		total?: number;
	};
}

interface BranchEntryLike {
	type?: string;
	message?: {
		role?: string;
		usage?: UsageLike;
	};
}

function finiteNonNegative(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

/** Aggregate cumulative token and USD spend from a session branch's assistant messages. */
export function summarizeBranchUsage(branch: readonly BranchEntryLike[] | undefined): BranchUsageSummary {
	let turns = 0;
	let input = 0;
	let output = 0;
	let cacheRead = 0;
	let cacheWrite = 0;
	let totalTokens = 0;
	let costUsd = 0;

	if (Array.isArray(branch)) {
		for (const entry of branch) {
			if (entry?.type !== "message") continue;
			const msg = entry.message;
			if (!msg || msg.role !== "assistant" || !msg.usage) continue;
			const u = msg.usage;
			const inTok = finiteNonNegative(u.input);
			const outTok = finiteNonNegative(u.output);
			const crTok = finiteNonNegative(u.cacheRead);
			const cwTok = finiteNonNegative(u.cacheWrite);
			const total = finiteNonNegative(u.totalTokens) || inTok + outTok + crTok + cwTok;
			const cost = finiteNonNegative(u.cost?.total);

			turns += 1;
			input += inTok;
			output += outTok;
			cacheRead += crTok;
			cacheWrite += cwTok;
			totalTokens += total;
			costUsd += cost;
		}
	}

	const cacheDenom = input + cacheRead + cacheWrite;
	const cacheHitRatePct = cacheDenom > 0 ? Math.round((cacheRead / cacheDenom) * 1000) / 10 : 0;
	const avgTokensPerTurn = turns > 0 ? Math.round(totalTokens / turns) : 0;

	return {
		turns,
		input,
		output,
		cacheRead,
		cacheWrite,
		totalTokens,
		costUsd,
		cacheHitRatePct,
		avgTokensPerTurn,
	};
}

/** Compact human-readable token count (`850`, `48.2k`, `1.25M`). */
export function formatTokens(tokens: number): string {
	if (!Number.isFinite(tokens) || tokens <= 0) return "0";
	if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(2).replace(/\.?0+$/, "")}M`;
	if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1).replace(/\.0$/, "")}k`;
	return String(Math.round(tokens));
}

/** Compact human-readable USD amount (`$0.00`, `$0.0042`, `$1.25`). */
export function formatUsd(usd: number): string {
	if (!Number.isFinite(usd) || usd <= 0) return "$0.00";
	return `$${usd.toFixed(usd < 0.01 ? 4 : 2)}`;
}
