/**
 * Per-session cost & token budget circuit breaker for frosty.omp (`/budget`).
 *
 * Bridges OMP's native USD `CostGate` (`session.warnCost` / `session.maxCost`)
 * with token-based caps (essential for flat-rate 5-hour quota plans and local
 * models where USD cost is $0) and persistent-mode integration.
 */

import { type BranchUsageSummary, formatTokens, formatUsd } from "./usage";

export interface FrostyBudgetConfig {
	warnCostUsd?: number;
	maxCostUsd?: number;
	warnTokens?: number;
	maxTokens?: number;
}

export interface PersistedBudgetSnapshot extends FrostyBudgetConfig {
	version: 1;
}

export interface BudgetEvaluation {
	exceededReason?: string;
	warningReason?: string;
}

/** Parse USD amounts like `5`, `2.50`, or `$0.75`. */
export function parseCostAmount(raw: string): number | undefined {
	const cleaned = raw.trim().replace(/^\$/, "");
	if (!cleaned) return undefined;
	const value = Number(cleaned);
	if (!Number.isFinite(value) || value <= 0) return undefined;
	return value;
}

/** Parse token counts with optional `k`/`m` suffix (`250000`, `250k`, `1.5m`). */
export function parseTokenAmount(raw: string): number | undefined {
	const cleaned = raw.trim().toLowerCase().replaceAll("_", "").replaceAll(",", "");
	const match = /^(\d+(?:\.\d+)?)\s*([km])?$/.exec(cleaned);
	if (!match) return undefined;
	const base = Number(match[1]);
	if (!Number.isFinite(base) || base <= 0) return undefined;
	const mult = match[2] === "m" ? 1_000_000 : match[2] === "k" ? 1_000 : 1;
	const total = Math.round(base * mult);
	return Number.isSafeInteger(total) && total > 0 ? total : undefined;
}

/** Parse `/budget set [--warn-cost N] [--max-cost N] [--warn-tokens N] [--max-tokens N]`. */
export function parseBudgetSetArgs(raw: string): { config: FrostyBudgetConfig; error?: string } {
	const tokens = raw.trim().split(/\s+/).filter(Boolean);
	const config: FrostyBudgetConfig = {};
	let sawAny = false;

	const takeValue = (flag: string, inlineVal: string | undefined, nextToken: string | undefined) => {
		const value = inlineVal ?? nextToken;
		if (value === undefined) {
			return { value: undefined, consumed: 0, error: `Missing value for ${flag}` };
		}
		return { value, consumed: inlineVal === undefined ? 2 : 1, error: undefined };
	};

	let i = 0;
	while (i < tokens.length) {
		const token = tokens[i]!;
		const eqIdx = token.indexOf("=");
		const flag = eqIdx > 0 ? token.slice(0, eqIdx) : token;
		const inlineVal = eqIdx > 0 ? token.slice(eqIdx + 1) : undefined;
		const nextToken = tokens[i + 1];

		if (flag === "--warn-cost" || flag === "-wc") {
			const res = takeValue(flag, inlineVal, nextToken);
			if (res.error) return { config, error: res.error };
			const parsed = parseCostAmount(res.value!);
			if (parsed === undefined) return { config, error: `Invalid USD amount for ${flag}: ${res.value}` };
			config.warnCostUsd = parsed;
			sawAny = true;
			i += res.consumed;
			continue;
		}
		if (flag === "--max-cost" || flag === "-mc") {
			const res = takeValue(flag, inlineVal, nextToken);
			if (res.error) return { config, error: res.error };
			const parsed = parseCostAmount(res.value!);
			if (parsed === undefined) return { config, error: `Invalid USD amount for ${flag}: ${res.value}` };
			config.maxCostUsd = parsed;
			sawAny = true;
			i += res.consumed;
			continue;
		}
		if (flag === "--warn-tokens" || flag === "-wt") {
			const res = takeValue(flag, inlineVal, nextToken);
			if (res.error) return { config, error: res.error };
			const parsed = parseTokenAmount(res.value!);
			if (parsed === undefined) return { config, error: `Invalid token count for ${flag}: ${res.value}` };
			config.warnTokens = parsed;
			sawAny = true;
			i += res.consumed;
			continue;
		}
		if (flag === "--max-tokens" || flag === "-mt") {
			const res = takeValue(flag, inlineVal, nextToken);
			if (res.error) return { config, error: res.error };
			const parsed = parseTokenAmount(res.value!);
			if (parsed === undefined) return { config, error: `Invalid token count for ${flag}: ${res.value}` };
			config.maxTokens = parsed;
			sawAny = true;
			i += res.consumed;
			continue;
		}

		return { config, error: `Unknown flag: ${token}` };
	}

	if (!sawAny) {
		return {
			config,
			error: "Specify at least one cap: --warn-cost, --max-cost, --warn-tokens, or --max-tokens",
		};
	}

	if (config.warnCostUsd !== undefined && config.maxCostUsd !== undefined && config.warnCostUsd > config.maxCostUsd) {
		return { config, error: "--warn-cost cannot exceed --max-cost" };
	}
	if (config.warnTokens !== undefined && config.maxTokens !== undefined && config.warnTokens > config.maxTokens) {
		return { config, error: "--warn-tokens cannot exceed --max-tokens" };
	}

	return { config };
}

/** Read optional default caps from `FROSTY_*` environment variables. */
export function loadEnvBudget(env: NodeJS.ProcessEnv = process.env): FrostyBudgetConfig {
	const cfg: FrostyBudgetConfig = {};
	if (env.FROSTY_WARN_COST) {
		const v = parseCostAmount(env.FROSTY_WARN_COST);
		if (v !== undefined) cfg.warnCostUsd = v;
	}
	if (env.FROSTY_MAX_COST) {
		const v = parseCostAmount(env.FROSTY_MAX_COST);
		if (v !== undefined) cfg.maxCostUsd = v;
	}
	if (env.FROSTY_WARN_TOKENS) {
		const v = parseTokenAmount(env.FROSTY_WARN_TOKENS);
		if (v !== undefined) cfg.warnTokens = v;
	}
	if (env.FROSTY_MAX_TOKENS) {
		const v = parseTokenAmount(env.FROSTY_MAX_TOKENS);
		if (v !== undefined) cfg.maxTokens = v;
	}
	return cfg;
}

/** Whether any cost or token cap is configured. */
export function hasAnyBudget(cfg: FrostyBudgetConfig): boolean {
	return (
		cfg.warnCostUsd !== undefined ||
		cfg.maxCostUsd !== undefined ||
		cfg.warnTokens !== undefined ||
		cfg.maxTokens !== undefined
	);
}

/** Evaluate hard-stop and soft-warning thresholds against current session usage. */
export function evaluateBudget(cfg: FrostyBudgetConfig, usage: BranchUsageSummary): BudgetEvaluation {
	if (cfg.maxCostUsd !== undefined && usage.costUsd >= cfg.maxCostUsd) {
		return {
			exceededReason: `cost cap reached (${formatUsd(usage.costUsd)} / ${formatUsd(cfg.maxCostUsd)})`,
		};
	}
	if (cfg.maxTokens !== undefined && usage.totalTokens >= cfg.maxTokens) {
		return {
			exceededReason: `token cap reached (${formatTokens(usage.totalTokens)} / ${formatTokens(cfg.maxTokens)} tokens)`,
		};
	}

	const warnings: string[] = [];
	if (cfg.warnCostUsd !== undefined && usage.costUsd >= cfg.warnCostUsd) {
		warnings.push(`cost ${formatUsd(usage.costUsd)} >= ${formatUsd(cfg.warnCostUsd)} warn`);
	}
	if (cfg.warnTokens !== undefined && usage.totalTokens >= cfg.warnTokens) {
		warnings.push(`tokens ${formatTokens(usage.totalTokens)} >= ${formatTokens(cfg.warnTokens)} warn`);
	}
	return warnings.length > 0 ? { warningReason: warnings.join(", ") } : {};
}

/** Compact one-line status badge for OMP's TUI status bar. Returns undefined when no budget is configured. */
export function formatBudgetStatusLine(
	cfg: FrostyBudgetConfig,
	usage: BranchUsageSummary,
	exceeded: boolean,
): string | undefined {
	if (!hasAnyBudget(cfg)) return undefined;
	const parts: string[] = [];
	if (cfg.maxCostUsd !== undefined) {
		parts.push(`${formatUsd(usage.costUsd)}/${formatUsd(cfg.maxCostUsd)}`);
	} else if (cfg.warnCostUsd !== undefined) {
		parts.push(`${formatUsd(usage.costUsd)} (warn ${formatUsd(cfg.warnCostUsd)})`);
	}
	if (cfg.maxTokens !== undefined) {
		parts.push(`${formatTokens(usage.totalTokens)}/${formatTokens(cfg.maxTokens)} tok`);
	} else if (cfg.warnTokens !== undefined) {
		parts.push(`${formatTokens(usage.totalTokens)} tok (warn ${formatTokens(cfg.warnTokens)})`);
	}
	const prefix = exceeded ? "BUDGET HIT" : "budget";
	return `${prefix}: ${parts.join(" · ")}`;
}

/** Serialize durable budget state into session branch history. */
export function serializeBudget(cfg: FrostyBudgetConfig): PersistedBudgetSnapshot {
	return {
		version: 1,
		...(cfg.warnCostUsd !== undefined ? { warnCostUsd: cfg.warnCostUsd } : {}),
		...(cfg.maxCostUsd !== undefined ? { maxCostUsd: cfg.maxCostUsd } : {}),
		...(cfg.warnTokens !== undefined ? { warnTokens: cfg.warnTokens } : {}),
		...(cfg.maxTokens !== undefined ? { maxTokens: cfg.maxTokens } : {}),
	};
}

/** Restore a persisted budget snapshot safely, falling back to `fallback` when absent/invalid. */
export function restoreBudgetSnapshot(snapshot: unknown, fallback: FrostyBudgetConfig): FrostyBudgetConfig {
	if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)) return { ...fallback };
	const data = snapshot as Partial<PersistedBudgetSnapshot>;
	if (data.version !== 1) return { ...fallback };
	const out: FrostyBudgetConfig = {};
	if (typeof data.warnCostUsd === "number" && Number.isFinite(data.warnCostUsd) && data.warnCostUsd > 0) {
		out.warnCostUsd = data.warnCostUsd;
	}
	if (typeof data.maxCostUsd === "number" && Number.isFinite(data.maxCostUsd) && data.maxCostUsd > 0) {
		out.maxCostUsd = data.maxCostUsd;
	}
	if (typeof data.warnTokens === "number" && Number.isSafeInteger(data.warnTokens) && data.warnTokens > 0) {
		out.warnTokens = data.warnTokens;
	}
	if (typeof data.maxTokens === "number" && Number.isSafeInteger(data.maxTokens) && data.maxTokens > 0) {
		out.maxTokens = data.maxTokens;
	}
	return out;
}
