/**
 * frosty.omp built-in QoL & community-driven guardrails extension.
 *
 * Addresses top recurring community pain points with stock oh-my-pi:
 * 1. Silent idle away-recap token drain (`recap.enabled` defaults to `true`
 *    upstream): frosty defaults `recap.enabled` to `false` unless explicitly
 *    configured by the user, preventing silent background quota burn.
 * 2. Context/tool-schema token bloat & local-model friendliness (`/lean` and
 *    `FROSTY_LEAN=1`): one-command toggle between the 6-tool minimalist Pi core
 *    and the full OMP tool surface.
 * 3. Per-session cost AND token circuit breaker (`/budget` + `FROSTY_*` env):
 *    syncs USD caps into OMP's native `CostGate` (covering subagents/judges)
 *    AND adds token caps vital for flat-rate 5-hour quota plans & local models,
 *    coordinating cleanly with built-in `persistent-mode`.
 * 4. Token, prompt-cache, and silent background-LLM transparency (`/spend` and
 *    `/frosty`): instant view of cache hit rate, spend, and which background
 *    LLM features are currently enabled.
 */

import { lookup } from "../config/registry";
import type { Settings } from "../config/settings";
import type { ExtensionAPI, ExtensionContext, ExtensionFactory } from "../extensibility/extensions";
import { isPersistentRunActive, registerPersistentBudgetGate } from "../persistent-mode";
import {
	evaluateBudget,
	formatBudgetStatusLine,
	type FrostyBudgetConfig,
	hasAnyBudget,
	loadEnvBudget,
	parseBudgetSetArgs,
	restoreBudgetSnapshot,
	serializeBudget,
} from "./budget";
import {
	computeLeanToolList,
	formatLeanStatusLine,
	parseLeanArgs,
	type PersistedLeanSnapshot,
} from "./lean";
import { formatTokens, formatUsd, summarizeBranchUsage } from "./usage";

export const FROSTY_BUDGET_ENTRY_TYPE = "frosty:budget";
export const FROSTY_LEAN_ENTRY_TYPE = "frosty:lean";

const AUDIT_SETTING_IDS = [
	{ id: "recap.enabled", label: "Idle Recap (away summary LLM call)" },
	{ id: "advisor.enabled", label: "Advisor (second-model turn review)" },
	{ id: "autolearn.enabled", label: "Auto-Learn (post-stop skill/memory nudge)" },
	{ id: "memories.enabled", label: "Legacy Memories background extraction" },
	{ id: "compaction.enabled", label: "Auto-Compaction" },
] as const;

export interface FrostyExtensionOptions {
	env?: NodeJS.ProcessEnv;
	disableUnconfiguredRecap?: boolean;
}

/**
 * Default `recap.enabled` to `false` when the user hasn't explicitly configured
 * it, preventing silent background LLM calls while idle.
 */
function applyQuietRecapDefault(settings: Settings | undefined): boolean {
	if (!settings) return false;
	const recap = lookup("recap.enabled");
	if (!recap) return false;
	if (recap.isConfigured(settings)) return false;
	recap.override(settings, false);
	return true;
}

/** Sync USD budget limits into OMP's native CostGate settings so subagents/judges respect them too. */
function syncNativeCostGateSettings(settings: Settings | undefined, budget: FrostyBudgetConfig): void {
	if (!settings) return;
	const warn = lookup("session.warnCost");
	const max = lookup("session.maxCost");
	if (warn && budget.warnCostUsd !== undefined) {
		warn.override(settings, budget.warnCostUsd);
	}
	if (max && budget.maxCostUsd !== undefined) {
		max.override(settings, budget.maxCostUsd);
	}
}

/** Format the `/spend` and silent background-LLM audit report. */
function formatSpendAuditReport(
	ctx: ExtensionContext,
	settings: Settings | undefined,
	budget: FrostyBudgetConfig,
	leanEnabled: boolean,
	activeToolsCount: number,
	fullToolsCount: number,
): string {
	const usage = summarizeBranchUsage(ctx.sessionManager.getBranch());
	const lines: string[] = [
		"frosty.omp session spend & efficiency:",
		`  Turns: ${usage.turns} · Total: ${formatTokens(usage.totalTokens)} tokens (avg ${formatTokens(usage.avgTokensPerTurn)}/turn)`,
		`  Breakdown: in ${formatTokens(usage.input)} · out ${formatTokens(usage.output)} · cache-read ${formatTokens(usage.cacheRead)} · cache-write ${formatTokens(usage.cacheWrite)}`,
		`  Prompt cache hit rate: ${usage.cacheHitRatePct}% · Session USD: ${formatUsd(usage.costUsd)}`,
		`  Tools: ${leanEnabled ? `LEAN (${activeToolsCount}/${fullToolsCount})` : `FULL (${activeToolsCount})`}`,
	];

	if (hasAnyBudget(budget)) {
		const ev = evaluateBudget(budget, usage);
		lines.push(
			`  Budget: ${formatBudgetStatusLine(budget, usage, Boolean(ev.exceededReason)) ?? "none"}`,
		);
	} else {
		lines.push("  Budget: none (set with /budget set --max-cost 5 --max-tokens 250k)");
	}

	if (settings) {
		const activeBg: string[] = [];
		const quietBg: string[] = [];
		for (const item of AUDIT_SETTING_IDS) {
			const handle = lookup(item.id);
			if (!handle) continue;
			const val = handle.get(settings);
			if (val === true) activeBg.push(`${item.id}=on (${item.label})`);
			else quietBg.push(`${item.id}=off`);
		}
		lines.push("  Background LLM features:");
		if (activeBg.length > 0) {
			for (const entry of activeBg) lines.push(`    [ON]  ${entry}`);
		} else {
			lines.push("    (none active — no silent background LLM calls)");
		}
		if (quietBg.length > 0) {
			lines.push(`    [OFF] ${quietBg.join(", ")}`);
		}
	}

	return lines.join("\n");
}

export function createFrostyExtensionWithOptions(options?: FrostyExtensionOptions): ExtensionFactory {
	return (pi: ExtensionAPI): void => {
		const env = options?.env ?? process.env;
		const disableRecap = options?.disableUnconfiguredRecap ?? true;
		pi.setLabel("Frosty QoL");

		const envBudget = loadEnvBudget(env);
		const envLean = env.FROSTY_LEAN === "1" || env.FROSTY_LEAN === "true";

		let budget: FrostyBudgetConfig = { ...envBudget };
		let warnedSignature: string | undefined;
		let overrideOnce = false;

		let leanEnabled = envLean;
		let leanInclude: string[] = [];
		let leanExclude: string[] = [];
		let savedFullTools: string[] | undefined;

		let lastCtx: ExtensionContext | undefined;
		let trackedSessionId: string | undefined;

		if (disableRecap) {
			applyQuietRecapDefault(pi.pi.settings);
		}
		syncNativeCostGateSettings(pi.pi.settings, budget);

		function currentUsage(ctx: ExtensionContext | undefined) {
			return summarizeBranchUsage(ctx?.sessionManager.getBranch());
		}

		function checkBudgetState(ctx: ExtensionContext | undefined) {
			const usage = currentUsage(ctx);
			const evaluation = evaluateBudget(budget, usage);
			const blocked = Boolean(evaluation.exceededReason) && !overrideOnce;
			return { usage, evaluation, blocked };
		}

		function syncUI(ctx: ExtensionContext | undefined): void {
			if (!ctx || ctx.agent.kind === "sub") return;
			const { usage, blocked } = checkBudgetState(ctx);
			ctx.ui.setStatus("frosty-budget", formatBudgetStatusLine(budget, usage, blocked));
			const activeCount = pi.getActiveTools().length;
			const fullCount = savedFullTools?.length ?? pi.getAllTools().length;
			ctx.ui.setStatus("frosty-lean", formatLeanStatusLine(leanEnabled, activeCount, fullCount));
		}

		function persistBudget(): void {
			try {
				pi.appendEntry(FROSTY_BUDGET_ENTRY_TYPE, serializeBudget(budget));
			} catch {
				// Ephemeral / in-memory sessions without persistence
			}
		}

		function persistLean(): void {
			try {
				const snapshot: PersistedLeanSnapshot = {
					version: 1,
					enabled: leanEnabled,
					...(leanInclude.length > 0 ? { include: leanInclude } : {}),
					...(leanExclude.length > 0 ? { exclude: leanExclude } : {}),
				};
				pi.appendEntry(FROSTY_LEAN_ENTRY_TYPE, snapshot);
			} catch {
				// Ignore persistence errors
			}
		}

		async function applyLeanState(ctx: ExtensionContext): Promise<{ activeCount: number; fullCount: number }> {
			const allTools = pi.getAllTools().map(t => t.name);
			const currentActive = pi.getActiveTools();
			if (leanEnabled) {
				if (!savedFullTools) {
					savedFullTools = currentActive.length > 0 ? [...currentActive] : [...allTools];
				}
				const sid = ctx.sessionManager.getSessionId();
				const target = computeLeanToolList(savedFullTools.length > 0 ? savedFullTools : allTools, {
					include: leanInclude,
					exclude: leanExclude,
					keepPersistent: isPersistentRunActive(sid),
				});
				await pi.setActiveTools(target);
				syncUI(ctx);
				return { activeCount: target.length, fullCount: savedFullTools.length };
			}
			const restore = savedFullTools ?? allTools;
			savedFullTools = undefined;
			await pi.setActiveTools(restore);
			syncUI(ctx);
			return { activeCount: restore.length, fullCount: restore.length };
		}

		async function restoreFromBranch(ctx: ExtensionContext): Promise<void> {
			lastCtx = ctx;
			trackedSessionId = ctx.sessionManager.getSessionId();
			overrideOnce = false;
			warnedSignature = undefined;

			const branch = ctx.sessionManager.getBranch();
			let latestBudget: unknown;
			let latestLean: unknown;
			for (const entry of branch) {
				if (entry.type === "custom" && entry.customType === FROSTY_BUDGET_ENTRY_TYPE) {
					latestBudget = entry.data;
				} else if (entry.type === "custom" && entry.customType === FROSTY_LEAN_ENTRY_TYPE) {
					latestLean = entry.data;
				}
			}

			budget = latestBudget !== undefined ? restoreBudgetSnapshot(latestBudget, envBudget) : { ...envBudget };
			syncNativeCostGateSettings(pi.pi.settings, budget);

			if (latestLean && typeof latestLean === "object" && !Array.isArray(latestLean)) {
				const l = latestLean as Partial<PersistedLeanSnapshot>;
				if (l.version === 1 && typeof l.enabled === "boolean") {
					leanEnabled = l.enabled;
					leanInclude = Array.isArray(l.include) ? l.include.filter((x): x is string => typeof x === "string") : [];
					leanExclude = Array.isArray(l.exclude) ? l.exclude.filter((x): x is string => typeof x === "string") : [];
				}
			} else {
				leanEnabled = envLean;
				leanInclude = [];
				leanExclude = [];
			}

			if (leanEnabled) {
				await applyLeanState(ctx);
			} else {
				syncUI(ctx);
			}
		}

		// Coordinate with persistent-mode so autonomous rounds cleanly pause on budget cap.
		const unregisterBudgetGate = registerPersistentBudgetGate(sessionId => {
			if (!lastCtx) return undefined;
			if (sessionId && trackedSessionId && sessionId !== trackedSessionId) return undefined;
			const { evaluation, blocked } = checkBudgetState(lastCtx);
			return blocked ? evaluation.exceededReason : undefined;
		});

		// =========================================================================
		// Slash Command: /budget
		// =========================================================================

		pi.registerCommand("budget", {
			description:
				"Session cost & token circuit breaker (status | set [--warn-cost $] [--max-cost $] [--warn-tokens N] [--max-tokens N] | override | clear)",
			getArgumentCompletions(prefix: string) {
				const subcommands = ["status", "set", "override", "clear"];
				const trimmed = prefix.trimStart();
				if (trimmed.includes(" ")) return null;
				return subcommands.filter(c => c.startsWith(trimmed)).map(c => ({ value: c, label: c }));
			},
			async handler(args: string, ctx: ExtensionContext) {
				lastCtx = ctx;
				const trimmed = args.trim();
				const spaceIdx = trimmed.indexOf(" ");
				const sub = (spaceIdx === -1 ? trimmed : trimmed.slice(0, spaceIdx)).toLowerCase() || "status";
				const restArgs = spaceIdx === -1 ? "" : trimmed.slice(spaceIdx + 1).trim();

				if (sub === "status") {
					const { usage, evaluation, blocked } = checkBudgetState(ctx);
					const line =
						formatBudgetStatusLine(budget, usage, blocked) ??
						`No session budget set (current: ${formatUsd(usage.costUsd)} · ${formatTokens(usage.totalTokens)} tokens)`;
					const suffix = evaluation.exceededReason
						? `\nStatus: ${overrideOnce ? "overridden for 1 turn" : "BLOCKED"} (${evaluation.exceededReason})`
						: evaluation.warningReason
							? `\nWarning: ${evaluation.warningReason}`
							: "";
					ctx.ui.notify(line + suffix, blocked ? "warning" : "info");
					return;
				}

				if (sub === "set") {
					const parsed = parseBudgetSetArgs(restArgs);
					if (parsed.error) {
						ctx.ui.notify(parsed.error, "warning");
						return;
					}
					budget = { ...budget, ...parsed.config };
					overrideOnce = false;
					warnedSignature = undefined;
					syncNativeCostGateSettings(pi.pi.settings, budget);
					persistBudget();
					syncUI(ctx);
					const { usage, blocked } = checkBudgetState(ctx);
					ctx.ui.notify(
						`Updated session ${formatBudgetStatusLine(budget, usage, blocked) ?? "budget"}.`,
						blocked ? "warning" : "info",
					);
					return;
				}

				if (sub === "override") {
					overrideOnce = true;
					syncUI(ctx);
					ctx.ui.notify("Budget hard cap overridden for the next turn (or raise caps with /budget set).", "info");
					return;
				}

				if (sub === "clear") {
					budget = {};
					overrideOnce = false;
					warnedSignature = undefined;
					// Clear runtime overrides on native CostGate if not set globally
					const warn = lookup("session.warnCost");
					const max = lookup("session.maxCost");
					if (warn && pi.pi.settings && !warn.isConfigured(pi.pi.settings)) {
						warn.override(pi.pi.settings, undefined);
					}
					if (max && pi.pi.settings && !max.isConfigured(pi.pi.settings)) {
						max.override(pi.pi.settings, undefined);
					}
					persistBudget();
					syncUI(ctx);
					ctx.ui.notify("Cleared frosty session budget caps.", "info");
					return;
				}

				ctx.ui.notify(
					"Usage: /budget <status | set [--warn-cost $] [--max-cost $] [--warn-tokens N] [--max-tokens N] | override | clear>",
					"warning",
				);
			},
		});

		// =========================================================================
		// Slash Command: /lean
		// =========================================================================

		pi.registerCommand("lean", {
			description: "Toggle Lean Mode (6 core Pi tools to save tokens & help local models: on [+tool...] | off | status)",
			getArgumentCompletions(prefix: string) {
				const subcommands = ["on", "off", "status"];
				const trimmed = prefix.trimStart();
				if (trimmed.includes(" ")) return null;
				return subcommands.filter(c => c.startsWith(trimmed)).map(c => ({ value: c, label: c }));
			},
			async handler(args: string, ctx: ExtensionContext) {
				lastCtx = ctx;
				const parsed = parseLeanArgs(args);
				if ("error" in parsed) {
					ctx.ui.notify(parsed.error, "warning");
					return;
				}
				if (parsed.action === "status") {
					const active = pi.getActiveTools();
					const fullCount = savedFullTools?.length ?? pi.getAllTools().length;
					ctx.ui.notify(
						leanEnabled
							? `Lean Mode is ON (${active.length}/${fullCount} tools): ${active.join(", ")}`
							: `Lean Mode is OFF (${active.length} tools active). Run \`/lean on\` to trim to core tools.`,
						"info",
					);
					return;
				}

				if (parsed.action === "on") {
					leanEnabled = true;
					leanInclude = parsed.include;
					leanExclude = parsed.exclude;
					const { activeCount, fullCount } = await applyLeanState(ctx);
					persistLean();
					ctx.ui.notify(
						`Lean Mode ON: ${activeCount}/${fullCount} tools active (${pi.getActiveTools().join(", ")}). Run \`/lean off\` to restore all.`,
						"info",
					);
					return;
				}

				leanEnabled = false;
				leanInclude = [];
				leanExclude = [];
				const { activeCount } = await applyLeanState(ctx);
				persistLean();
				ctx.ui.notify(`Lean Mode OFF: restored ${activeCount} tools.`, "info");
			},
		});

		// =========================================================================
		// Slash Command: /spend
		// =========================================================================

		pi.registerCommand("spend", {
			description: "Show session token spend, prompt cache hit rate, and silent background LLM audit",
			async handler(_args: string, ctx: ExtensionContext) {
				lastCtx = ctx;
				const activeCount = pi.getActiveTools().length;
				const fullCount = savedFullTools?.length ?? pi.getAllTools().length;
				ctx.ui.notify(
					formatSpendAuditReport(ctx, pi.pi.settings, budget, leanEnabled, activeCount, fullCount),
					"info",
				);
			},
		});

		// =========================================================================
		// Slash Command: /frosty
		// =========================================================================

		pi.registerCommand("frosty", {
			description: "frosty.omp QoL hub (status | eco | full | help)",
			getArgumentCompletions(prefix: string) {
				const subcommands = ["status", "eco", "full", "help"];
				const trimmed = prefix.trimStart();
				if (trimmed.includes(" ")) return null;
				return subcommands.filter(c => c.startsWith(trimmed)).map(c => ({ value: c, label: c }));
			},
			async handler(args: string, ctx: ExtensionContext) {
				lastCtx = ctx;
				const sub = args.trim().toLowerCase() || "status";
				if (sub === "help") {
					ctx.ui.notify(
						[
							"frosty.omp built-in enhancements:",
							"  /persistent  Autonomous multi-round mode + read-only parallel specialists",
							"  /lean        Toggle minimalist 6-tool mode (saves tokens; great for local models)",
							"  /budget      Session USD & token circuit breaker (pauses persistent mode on cap)",
							"  /spend       Token breakdown, prompt cache hit rate & silent background LLM audit",
							"  /frosty eco  Enable Lean Mode + ensure idle away-recap is off",
							"  /frosty full Restore full OMP toolset",
						].join("\n"),
						"info",
					);
					return;
				}
				if (sub === "eco") {
					leanEnabled = true;
					leanInclude = [];
					leanExclude = [];
					const recap = lookup("recap.enabled");
					if (recap && pi.pi.settings) {
						recap.override(pi.pi.settings, false);
					}
					const { activeCount, fullCount } = await applyLeanState(ctx);
					persistLean();
					ctx.ui.notify(
						`Frosty Eco Mode enabled: ${activeCount}/${fullCount} tools active, idle recap disabled. Optional: set a cap with /budget set --max-tokens 250k`,
						"info",
					);
					return;
				}
				if (sub === "full") {
					leanEnabled = false;
					leanInclude = [];
					leanExclude = [];
					const { activeCount } = await applyLeanState(ctx);
					persistLean();
					ctx.ui.notify(`Frosty Full Mode restored: ${activeCount} tools active.`, "info");
					return;
				}
				const activeCount = pi.getActiveTools().length;
				const fullCount = savedFullTools?.length ?? pi.getAllTools().length;
				ctx.ui.notify(
					formatSpendAuditReport(ctx, pi.pi.settings, budget, leanEnabled, activeCount, fullCount),
					"info",
				);
			},
		});

		// =========================================================================
		// Lifecycle & Enforcement Hooks
		// =========================================================================

		pi.on("session_start", async (_event, ctx) => {
			if (ctx.agent.kind === "sub") return;
			if (disableRecap) applyQuietRecapDefault(pi.pi.settings);
			await restoreFromBranch(ctx);
		});

		pi.on("session_switch", async (event, ctx) => {
			if (ctx.agent.kind === "sub") return;
			if (event.reason === "new") {
				lastCtx = ctx;
				trackedSessionId = ctx.sessionManager.getSessionId();
				budget = { ...envBudget };
				warnedSignature = undefined;
				overrideOnce = false;
				leanEnabled = envLean;
				leanInclude = [];
				leanExclude = [];
				savedFullTools = undefined;
				syncNativeCostGateSettings(pi.pi.settings, budget);
				if (leanEnabled) await applyLeanState(ctx);
				else syncUI(ctx);
				return;
			}
			await restoreFromBranch(ctx);
		});

		pi.on("session_branch", async (_event, ctx) => {
			if (ctx.agent.kind === "sub") return;
			await restoreFromBranch(ctx);
		});

		pi.on("session_tree", async (_event, ctx) => {
			if (ctx.agent.kind === "sub") return;
			await restoreFromBranch(ctx);
		});

		pi.on("session_clear", async (_event, ctx) => {
			if (ctx.agent.kind === "sub") return;
			warnedSignature = undefined;
			overrideOnce = false;
			syncUI(ctx);
		});

		pi.on("session_shutdown", async (_event, ctx) => {
			unregisterBudgetGate();
			if (ctx.agent.kind !== "sub") {
				ctx.ui.setStatus("frosty-budget", undefined);
				ctx.ui.setStatus("frosty-lean", undefined);
			}
		});

		pi.on("input", async (event, ctx) => {
			if (ctx.agent.kind === "sub") return;
			lastCtx = ctx;
			const trimmed = event.text.trim();
			// Never block slash commands so the operator can inspect/override/clear budget or compact.
			if (trimmed.startsWith("/")) return;
			const { evaluation, blocked } = checkBudgetState(ctx);
			if (blocked && evaluation.exceededReason) {
				ctx.ui.notify(
					`Blocked prompt: ${evaluation.exceededReason}. Use /budget override, /budget set ..., or /budget clear to continue.`,
					"error",
				);
				syncUI(ctx);
				return { handled: true };
			}
		});

		pi.on("tool_call", async (_event, ctx) => {
			if (ctx.agent.kind === "sub") return;
			lastCtx = ctx;
			const { evaluation, blocked } = checkBudgetState(ctx);
			if (blocked && evaluation.exceededReason) {
				return {
					block: true,
					reason: `Frosty session ${evaluation.exceededReason}. Inform the user and stop calling tools.`,
				};
			}
		});

		pi.on("turn_end", async (_event, ctx) => {
			if (ctx.agent.kind === "sub") return;
			lastCtx = ctx;
			const { evaluation, blocked } = checkBudgetState(ctx);
			if (evaluation.warningReason && warnedSignature !== evaluation.warningReason) {
				warnedSignature = evaluation.warningReason;
				ctx.ui.notify(`Frosty budget warning: ${evaluation.warningReason}`, "warning");
			}
			if (blocked && evaluation.exceededReason) {
				ctx.ui.notify(`Frosty budget limit reached: ${evaluation.exceededReason}`, "error");
			}
			syncUI(ctx);
		});

		pi.on("agent_end", async (_event, ctx) => {
			if (ctx.agent.kind === "sub") return;
			lastCtx = ctx;
			// One-turn override expires once the agent turn finishes.
			overrideOnce = false;
			syncUI(ctx);
		});
	};
}

export const createFrostyExtension: ExtensionFactory = createFrostyExtensionWithOptions();
