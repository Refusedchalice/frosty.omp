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

import * as childProcess from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { isTernPane } from "@oh-my-pi/pi-tui/driver/caps/identity";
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
import { computeLeanToolList, formatLeanStatusLine, parseLeanArgs, type PersistedLeanSnapshot } from "./lean";
import {
	auditRecordsToSarif,
	auditSecurityPosture,
	createDefaultShieldConfig,
	evaluateToolCallSecurity,
	evaluateToolResultSecurity,
	formatPostureReport,
	formatScanReport,
	formatShieldStatusLine,
	getSharedShieldRuntime,
	isShieldMode,
	McpIntegrityMonitor,
	restoreShieldSnapshot,
	scanFindingsToSarif,
	scanWorkspaceSecurity,
	type SecurityAuditRecord,
	SecurityAuditLedger,
	serializeShieldConfig,
	type ShieldConfig,
	verifyAuditLogFile,
} from "./security";
import {
	buildTernInstallPlan,
	buildTernLaunchPlan,
	findTernBinary,
	formatTernDoctorReport,
	formatTernInfoReport,
	formatTernStatusReport,
	probeTernEnvironment,
	resolveFrostyExecutable,
	TERN_INSTALL_PS1_URL,
	TERN_INSTALL_SH_URL,
	TERN_SYSTEM_NOTE,
} from "./tern";
import { formatTokens, formatUsd, summarizeBranchUsage } from "./usage";

export const FROSTY_BUDGET_ENTRY_TYPE = "frosty:budget";
export const FROSTY_LEAN_ENTRY_TYPE = "frosty:lean";
export const FROSTY_SHIELD_ENTRY_TYPE = "frosty:shield";
export const FROSTY_AUDIT_ENTRY_TYPE = "frosty:security-audit";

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
	/** Share live Shield policy & audit ledger with spawned subagents in this process. */
	shareShieldWithSubagents?: boolean;
	/** Optional home directory override (for deterministic security tests). */
	homeDir?: string;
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
		lines.push(`  Budget: ${formatBudgetStatusLine(budget, usage, Boolean(ev.exceededReason)) ?? "none"}`);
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
		const homeDir = options?.homeDir;
		pi.setLabel("Frosty QoL + Shield");

		const envBudget = loadEnvBudget(env);
		const envLean = env.FROSTY_LEAN === "1" || env.FROSTY_LEAN === "true";
		const envShield = createDefaultShieldConfig(env);

		let budget: FrostyBudgetConfig = { ...envBudget };
		let warnedSignature: string | undefined;
		let overrideOnce = false;

		let leanEnabled = envLean;
		let leanInclude: string[] = [];
		let leanExclude: string[] = [];
		let savedFullTools: string[] | undefined;

		const sharedShield = options?.shareShieldWithSubagents ? getSharedShieldRuntime(env) : undefined;
		let shieldConfig: ShieldConfig = sharedShield ? sharedShield.config : { ...envShield };
		const auditLedger: SecurityAuditLedger = sharedShield
			? sharedShield.ledger
			: new SecurityAuditLedger(shieldConfig.auditLogPath);
		const mcpMonitor: McpIntegrityMonitor = sharedShield ? sharedShield.mcpMonitor : new McpIntegrityMonitor();

		let lastCtx: ExtensionContext | undefined;
		let trackedSessionId: string | undefined;

		function replaceShieldConfig(next: ShieldConfig): void {
			if (sharedShield) {
				Object.assign(sharedShield.config, next);
				shieldConfig = sharedShield.config;
			} else {
				shieldConfig = next;
			}
			auditLedger.setSinkPath(shieldConfig.auditLogPath);
		}

		function persistShield(): void {
			try {
				pi.appendEntry(FROSTY_SHIELD_ENTRY_TYPE, serializeShieldConfig(shieldConfig));
			} catch {
				// Ephemeral / in-memory sessions without persistence
			}
		}

		function persistAuditRecord(record: SecurityAuditRecord, ctx: ExtensionContext): void {
			if (ctx.agent.kind === "sub") return;
			try {
				pi.appendEntry(FROSTY_AUDIT_ENTRY_TYPE, record);
			} catch {
				// Ignore persistence errors
			}
		}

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
			const counts = auditLedger.getCounts();
			ctx.ui.setStatus("frosty-shield", formatShieldStatusLine(shieldConfig, counts.blocked, counts.warned));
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
			let latestShield: unknown;
			const restoredAudit: SecurityAuditRecord[] = [];
			for (const entry of branch) {
				if (entry.type === "custom" && entry.customType === FROSTY_BUDGET_ENTRY_TYPE) {
					latestBudget = entry.data;
				} else if (entry.type === "custom" && entry.customType === FROSTY_LEAN_ENTRY_TYPE) {
					latestLean = entry.data;
				} else if (entry.type === "custom" && entry.customType === FROSTY_SHIELD_ENTRY_TYPE) {
					latestShield = entry.data;
				} else if (
					entry.type === "custom" &&
					entry.customType === FROSTY_AUDIT_ENTRY_TYPE &&
					entry.data &&
					typeof entry.data === "object"
				) {
					restoredAudit.push(entry.data as SecurityAuditRecord);
				}
			}

			budget = latestBudget !== undefined ? restoreBudgetSnapshot(latestBudget, envBudget) : { ...envBudget };
			syncNativeCostGateSettings(pi.pi.settings, budget);
			replaceShieldConfig(
				latestShield !== undefined ? restoreShieldSnapshot(latestShield, envShield) : { ...envShield },
			);
			if (restoredAudit.length > 0) {
				auditLedger.restore(restoredAudit);
			}

			if (latestLean && typeof latestLean === "object" && !Array.isArray(latestLean)) {
				const l = latestLean as Partial<PersistedLeanSnapshot>;
				if (l.version === 1 && typeof l.enabled === "boolean") {
					leanEnabled = l.enabled;
					leanInclude = Array.isArray(l.include)
						? l.include.filter((x): x is string => typeof x === "string")
						: [];
					leanExclude = Array.isArray(l.exclude)
						? l.exclude.filter((x): x is string => typeof x === "string")
						: [];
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
			description:
				"Toggle Lean Mode (6 core Pi tools to save tokens & help local models: on [+tool...] | off | status)",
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
			description: "frosty.omp QoL & Security hub (status | eco | hardened | full | help)",
			getArgumentCompletions(prefix: string) {
				const subcommands = ["status", "eco", "hardened", "full", "help"];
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
							"  /persistent      Autonomous multi-round mode + read-only parallel specialists",
							"  /lean            Toggle minimalist 6-tool mode (saves tokens; great for local models)",
							"  /budget          Session USD & token circuit breaker (pauses persistent mode on cap)",
							"  /spend           Token breakdown, prompt cache hit rate & silent background LLM audit",
							"  /shield          Runtime cybersecurity guard (mode, allow/deny rules, egress, posture)",
							"  /scan            Static workspace/staged scanner (secrets, SAST, Trojan Source, SARIF)",
							"  /audit           Tamper-evident SHA-256 hash-chained security audit ledger",
							"  /tern            Tern GPU terminal workspace integration (status, doctor, open, split, install)",
							"  /frosty eco      Enable Lean Mode + ensure idle away-recap is off",
							"  /frosty hardened Enable Shield strict + full secret redaction + gitGuard + no auto-MCP/recap",
							"  /frosty full     Restore full OMP toolset",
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
				if (sub === "hardened" || sub === "shield") {
					replaceShieldConfig({ ...shieldConfig, mode: "strict", allowOnce: false });
					persistShield();
					if (pi.pi.settings) {
						lookup("secrets.enabled")?.override(pi.pi.settings, "on");
						lookup("bash.gitGuard")?.override(pi.pi.settings, true);
						lookup("recap.enabled")?.override(pi.pi.settings, false);
						lookup("mcp.enableProjectConfig")?.override(pi.pi.settings, false);
					}
					syncUI(ctx);
					const posture = auditSecurityPosture({
						settings: pi.pi.settings,
						shieldConfig,
						cwd: ctx.cwd,
						env,
						homeDir,
					});
					ctx.ui.notify(
						[
							"Frosty Hardened Mode enabled:",
							"  • Frosty Shield: strict (workspace confinement, SSRF/egress, injection quarantine, secret scrubbing)",
							"  • secrets.enabled=on, bash.gitGuard=true, recap.enabled=false, mcp.enableProjectConfig=false",
							`  • Security posture score: ${posture.score}/100 (Grade ${posture.grade})`,
						].join("\n"),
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
				const counts = auditLedger.getCounts();
				const baseReport = formatSpendAuditReport(ctx, pi.pi.settings, budget, leanEnabled, activeCount, fullCount);
				const ternProbe = probeTernEnvironment({ env, homeDir });
				const ternLine = ternProbe.nativeSurfaceActive
					? `native TSP v${ternProbe.tspVersion} (${ternProbe.negotiatedFeatures.join(", ") || "core"})`
					: ternProbe.binaryPath
						? `installed${ternProbe.version ? ` v${ternProbe.version}` : ""} (run \`frosty.omp tern\` for native GPU UI)`
						: "not installed (`frosty.omp tern install`)";
				ctx.ui.notify(
					`${baseReport}\n  Frosty Shield: ${shieldConfig.mode} (${counts.blocked} blocked · ${counts.warned} warned · ${counts.sanitized} sanitized)\n  Tern Workspace: ${ternLine}`,
					"info",
				);
			},
		});

		// =========================================================================
		// Tern Native Terminal Workspace Integration (/tern)
		// =========================================================================

		pi.registerCommand("tern", {
			description:
				"Inspect or drive Tern (MIT GPU terminal workspace) integration (status | doctor | info | open | split | ls | install)",
			getArgumentCompletions(prefix: string) {
				const subcommands = ["status", "doctor", "info", "open", "split", "ls", "install", "help"];
				const trimmed = prefix.trimStart();
				if (trimmed.includes(" ")) return null;
				return subcommands.filter(c => c.startsWith(trimmed)).map(c => ({ value: c, label: c }));
			},
			async handler(args: string, ctx: ExtensionContext) {
				lastCtx = ctx;
				const tokens = args.trim().split(/\s+/).filter(Boolean);
				const sub = (tokens[0] ?? "status").toLowerCase();
				const rest = tokens.slice(1);

				if (sub === "help" || sub === "-h" || sub === "--help") {
					ctx.ui.notify(
						[
							"Tern workspace integration commands:",
							"  /tern status                 Show live Tern TSP surface, binary, daemon, and feature state",
							"  /tern doctor                 Diagnose Tern CLI, TSP handshake, multiplexers, and display server",
							"  /tern info                   Explain how Tern works with frosty.omp",
							"  /tern open [file[:line]...]  Open files in Tern blocks, or open frosty.omp in Tern if omitted",
							"  /tern split [right|down]     Split the current Tern pane (passes remaining args to `tern split`)",
							"  /tern ls                     List active Tern sessions, tabs, and blocks",
							"  /tern install [--run]        Show (or run) Stencil's signed MIT Tern installer",
						].join("\n"),
						"info",
					);
					return;
				}

				if (sub === "info") {
					ctx.ui.notify(formatTernInfoReport(), "info");
					return;
				}

				if (sub === "status" || sub === "doctor") {
					const probe = probeTernEnvironment({ env, homeDir });
					ctx.ui.notify(sub === "doctor" ? formatTernDoctorReport(probe) : formatTernStatusReport(probe), "info");
					return;
				}

				if (sub === "install") {
					const shouldRun = rest.includes("--run");
					const versionIdx = rest.indexOf("--version");
					const version = versionIdx >= 0 ? rest[versionIdx + 1] : undefined;
					let plan;
					try {
						plan = buildTernInstallPlan({ version });
					} catch (err) {
						ctx.ui.notify(err instanceof Error ? err.message : String(err), "error");
						return;
					}
					if (!shouldRun) {
						const shellCmd =
							process.platform === "win32"
								? `irm ${TERN_INSTALL_PS1_URL} | iex`
								: `curl -fsSL ${TERN_INSTALL_SH_URL} | sh${version ? ` -s -- --version ${version}` : ""}`;
						ctx.ui.notify(
							[
								"Install Tern (MIT, Stencil Labs) via signed release installer:",
								`  Terminal:  frosty.omp tern install${version ? ` --version ${version}` : ""}`,
								`  Shell:     ${shellCmd}`,
								"  Or run `/tern install --run` right here to execute it now.",
							].join("\n"),
							"info",
						);
						return;
					}
					const result = childProcess.spawnSync(plan.command, [...plan.args], {
						encoding: "utf8",
						timeout: 120_000,
						env,
					});
					if (result.status === 0) {
						const after = probeTernEnvironment({ env, homeDir });
						ctx.ui.notify(
							`Tern installed successfully${after.version ? ` (v${after.version})` : ""}. Launch with \`frosty.omp tern\`.`,
							"info",
						);
					} else {
						const detail = (result.stderr || result.stdout || result.error?.message || "unknown error").trim();
						ctx.ui.notify(`Tern install failed (exit ${result.status ?? "error"}): ${detail}`, "error");
					}
					return;
				}

				const ternBin = findTernBinary({ env, homeDir });
				if (!ternBin) {
					ctx.ui.notify(
						"Tern is not installed yet. Run `frosty.omp tern install` (or `/tern install --run`) first.",
						"warning",
					);
					return;
				}

				if (sub === "ls") {
					const res = childProcess.spawnSync(ternBin, ["ls", ...rest], {
						encoding: "utf8",
						timeout: 5_000,
						env,
					});
					const out = (res.stdout || res.stderr || "").trim();
					ctx.ui.notify(
						out || (res.status === 0 ? "No active Tern sessions." : "Failed to query `tern ls`."),
						res.status === 0 ? "info" : "warning",
					);
					return;
				}

				if (sub === "split") {
					const res = childProcess.spawnSync(ternBin, ["split", ...rest], {
						encoding: "utf8",
						timeout: 5_000,
						cwd: ctx.cwd,
						env,
					});
					const out = (res.stdout || res.stderr || "").trim();
					ctx.ui.notify(
						res.status === 0
							? out || "Split opened in Tern."
							: `tern split failed: ${out || res.error?.message || "error"}`,
						res.status === 0 ? "info" : "error",
					);
					return;
				}

				if (sub === "open") {
					if (rest.length > 0) {
						const res = childProcess.spawnSync(ternBin, ["open", ...rest], {
							encoding: "utf8",
							timeout: 5_000,
							cwd: ctx.cwd,
							env,
						});
						const out = (res.stdout || res.stderr || "").trim();
						ctx.ui.notify(
							res.status === 0
								? out || `Opened ${rest.join(" ")} in Tern.`
								: `tern open failed: ${out || res.error?.message || "error"}`,
							res.status === 0 ? "info" : "error",
						);
						return;
					}
					const frostyBin = resolveFrostyExecutable({ env, homeDir });
					const plan = buildTernLaunchPlan({
						ternBinary: ternBin,
						frostyExecutable: frostyBin,
						dir: ctx.cwd,
						env,
					});
					const child = childProcess.spawn(plan.command, [...plan.args], {
						detached: true,
						stdio: "ignore",
						env,
					});
					child.unref();
					ctx.ui.notify(`Launching frosty.omp in Tern (${ctx.cwd})...`, "info");
					return;
				}

				ctx.ui.notify(`Unknown /tern subcommand "${sub}". Run /tern help for usage.`, "warning");
			},
		});

		// =========================================================================
		// Frosty Shield Cybersecurity Commands (/shield, /scan, /audit)
		// =========================================================================

		pi.registerCommand("shield", {
			description: "Configure Frosty Shield runtime cybersecurity guardrails and run posture audits",
			getArgumentCompletions(prefix: string) {
				const subcommands = [
					"status",
					"mode",
					"allow",
					"allow-once",
					"deny",
					"egress",
					"mcp",
					"posture",
					"reset",
					"help",
				];
				const trimmed = prefix.trimStart();
				if (trimmed.includes(" ")) {
					if (trimmed.startsWith("mode ")) {
						const tail = trimmed.slice(5).trimStart();
						return ["off", "audit", "standard", "strict"]
							.filter(m => m.startsWith(tail))
							.map(m => ({ value: `mode ${m}`, label: m }));
					}
					return null;
				}
				return subcommands.filter(c => c.startsWith(trimmed)).map(c => ({ value: c, label: c }));
			},
			async handler(args: string, ctx: ExtensionContext) {
				lastCtx = ctx;
				const tokens = args.trim().split(/\s+/).filter(Boolean);
				const sub = (tokens[0] ?? "status").toLowerCase();

				if (sub === "help" || sub === "-h" || sub === "--help") {
					ctx.ui.notify(
						[
							"Frosty Shield commands:",
							"  /shield status                            Show active mode, allow/deny policies, and event counts",
							"  /shield mode <off|audit|standard|strict>  Set runtime enforcement level",
							"  /shield allow <RULE|path|domain>          Allowlist a SHIELD-* rule ID, path prefix, or domain",
							"  /shield allow-once                        Permit the next blocked tool call once",
							"  /shield deny <domain>                     Block outbound requests to a domain",
							"  /shield egress [status|allow <d>|deny <d>|clear]  Manage network egress policy",
							"  /shield mcp [scan|rehash]                 Inspect MCP tools for poisoning & rug-pull mutations",
							"  /shield posture                           Audit OMP settings, file perms, and env secret exposure",
							"  /shield reset                             Reset custom allow/deny policies to env defaults",
						].join("\n"),
						"info",
					);
					return;
				}

				if (sub === "mode" || isShieldMode(sub)) {
					const rawMode = sub === "mode" ? (tokens[1] ?? "").toLowerCase() : sub;
					if (!isShieldMode(rawMode)) {
						ctx.ui.notify("Usage: /shield mode <off|audit|standard|strict>", "warning");
						return;
					}
					replaceShieldConfig({ ...shieldConfig, mode: rawMode, allowOnce: false });
					persistShield();
					syncUI(ctx);
					ctx.ui.notify(`Frosty Shield mode set to '${rawMode}'.`, rawMode === "off" ? "warning" : "info");
					return;
				}

				if (sub === "allow-once" || sub === "override") {
					replaceShieldConfig({ ...shieldConfig, allowOnce: true });
					ctx.ui.notify("Frosty Shield one-shot override armed for the next blocked tool call.", "warning");
					return;
				}

				if (sub === "allow") {
					const target = tokens.slice(1).join(" ").trim();
					if (!target) {
						ctx.ui.notify("Usage: /shield allow <SHIELD-RULE-ID | path | domain>", "warning");
						return;
					}
					if (/^SHIELD-[A-Z]+-\d+$/i.test(target)) {
						const upper = target.toUpperCase();
						if (!shieldConfig.allowedRules.includes(upper)) {
							replaceShieldConfig({ ...shieldConfig, allowedRules: [...shieldConfig.allowedRules, upper] });
							persistShield();
						}
						ctx.ui.notify(`Frosty Shield allowlisted rule ${upper} for this session.`, "info");
						return;
					}
					if (
						target.startsWith("/") ||
						target.startsWith("~/") ||
						target.startsWith(".") ||
						target.includes("/")
					) {
						if (!shieldConfig.allowedPaths.includes(target)) {
							replaceShieldConfig({ ...shieldConfig, allowedPaths: [...shieldConfig.allowedPaths, target] });
							persistShield();
						}
						ctx.ui.notify(`Frosty Shield allowlisted path '${target}' for this session.`, "info");
						return;
					}
					const domain = target.toLowerCase();
					const allowedDomains = shieldConfig.allowedDomains.includes(domain)
						? shieldConfig.allowedDomains
						: [...shieldConfig.allowedDomains, domain];
					const deniedDomains = shieldConfig.deniedDomains.filter(d => d !== domain);
					replaceShieldConfig({ ...shieldConfig, allowedDomains, deniedDomains });
					persistShield();
					ctx.ui.notify(`Frosty Shield allowlisted egress domain '${domain}'.`, "info");
					return;
				}

				if (sub === "deny") {
					const domain = (tokens[1] ?? "").trim().toLowerCase();
					if (!domain) {
						ctx.ui.notify("Usage: /shield deny <domain>", "warning");
						return;
					}
					const deniedDomains = shieldConfig.deniedDomains.includes(domain)
						? shieldConfig.deniedDomains
						: [...shieldConfig.deniedDomains, domain];
					const allowedDomains = shieldConfig.allowedDomains.filter(d => d !== domain);
					replaceShieldConfig({ ...shieldConfig, allowedDomains, deniedDomains });
					persistShield();
					ctx.ui.notify(`Frosty Shield added '${domain}' to the egress denylist.`, "info");
					return;
				}

				if (sub === "egress") {
					const action = (tokens[1] ?? "status").toLowerCase();
					const domain = (tokens[2] ?? "").trim().toLowerCase();
					if (action === "allow" && domain) {
						const allowedDomains = shieldConfig.allowedDomains.includes(domain)
							? shieldConfig.allowedDomains
							: [...shieldConfig.allowedDomains, domain];
						const deniedDomains = shieldConfig.deniedDomains.filter(d => d !== domain);
						replaceShieldConfig({ ...shieldConfig, allowedDomains, deniedDomains });
						persistShield();
						ctx.ui.notify(`Frosty Shield egress allowlist updated: ${allowedDomains.join(", ")}`, "info");
						return;
					}
					if (action === "deny" && domain) {
						const deniedDomains = shieldConfig.deniedDomains.includes(domain)
							? shieldConfig.deniedDomains
							: [...shieldConfig.deniedDomains, domain];
						const allowedDomains = shieldConfig.allowedDomains.filter(d => d !== domain);
						replaceShieldConfig({ ...shieldConfig, allowedDomains, deniedDomains });
						persistShield();
						ctx.ui.notify(`Frosty Shield egress denylist updated: ${deniedDomains.join(", ")}`, "info");
						return;
					}
					if (action === "clear") {
						replaceShieldConfig({ ...shieldConfig, allowedDomains: [], deniedDomains: [] });
						persistShield();
						ctx.ui.notify("Frosty Shield egress allowlist and denylist cleared.", "info");
						return;
					}
					ctx.ui.notify(
						[
							"Frosty Shield Egress Policy:",
							`  Allowlist: ${shieldConfig.allowedDomains.length > 0 ? shieldConfig.allowedDomains.join(", ") : "(unrestricted except metadata/exfil sinks)"}`,
							`  Denylist:  ${shieldConfig.deniedDomains.length > 0 ? shieldConfig.deniedDomains.join(", ") : "(none)"}`,
						].join("\n"),
						"info",
					);
					return;
				}

				if (sub === "mcp") {
					const action = (tokens[1] ?? "scan").toLowerCase();
					const tools = pi.getAllTools();
					if (action === "rehash") {
						const count = mcpMonitor.rehashAll(tools);
						ctx.ui.notify(`Frosty Shield re-baselined SHA-256 fingerprints for ${count} MCP tool(s).`, "info");
						return;
					}
					const findings = mcpMonitor.inspectTools(tools);
					const fps = mcpMonitor.getFingerprints();
					if (findings.length === 0) {
						ctx.ui.notify(
							`Frosty Shield MCP Integrity Check: ${fps.length} MCP tool(s) fingerprinted — CLEAN (no poisoning or rug-pull mutations detected).`,
							"info",
						);
						return;
					}
					const lines = [
						`Frosty Shield MCP Integrity Alert (${findings.length} finding(s) across ${fps.length} fingerprinted tool(s)):`,
						...findings.map(
							f =>
								`  [${f.severity.toUpperCase()}] ${f.ruleId} — ${f.title}${f.evidence ? ` (${f.evidence})` : ""}`,
						),
					];
					ctx.ui.notify(lines.join("\n"), "error");
					return;
				}

				if (sub === "posture" || sub === "audit") {
					const report = auditSecurityPosture({
						settings: pi.pi.settings,
						shieldConfig,
						cwd: ctx.cwd,
						env,
						homeDir,
					});
					ctx.ui.notify(formatPostureReport(report), report.score < 70 ? "warning" : "info");
					return;
				}

				if (sub === "reset") {
					replaceShieldConfig({ ...envShield, allowOnce: false });
					persistShield();
					syncUI(ctx);
					ctx.ui.notify(`Frosty Shield policy reset to defaults (mode: ${shieldConfig.mode}).`, "info");
					return;
				}

				const counts = auditLedger.getCounts();
				const chain = auditLedger.verify();
				ctx.ui.notify(
					[
						"Frosty Shield Status:",
						`  Mode: ${shieldConfig.mode}${shieldConfig.allowOnce ? " (one-shot override ARMED)" : ""}`,
						`  Events: ${counts.total} total (${counts.blocked} blocked, ${counts.warned} warned, ${counts.sanitized} sanitized, ${counts.overridden} overridden)`,
						`  Audit chain: ${chain.valid ? `VERIFIED (${chain.checked} records)` : `TAMPER ALERT: ${chain.reason}`}`,
						`  Allowed rules:   ${shieldConfig.allowedRules.length > 0 ? shieldConfig.allowedRules.join(", ") : "(none)"}`,
						`  Allowed paths:   ${shieldConfig.allowedPaths.length > 0 ? shieldConfig.allowedPaths.join(", ") : "(workspace default)"}`,
						`  Allowed domains: ${shieldConfig.allowedDomains.length > 0 ? shieldConfig.allowedDomains.join(", ") : "(default)"}`,
						`  Denied domains:  ${shieldConfig.deniedDomains.length > 0 ? shieldConfig.deniedDomains.join(", ") : "(none)"}`,
					].join("\n"),
					"info",
				);
			},
		});

		pi.registerCommand("scan", {
			description: "Run Frosty Shield static security scan (secrets, SAST, Trojan Source, SARIF export)",
			getArgumentCompletions(prefix: string) {
				const opts = ["--staged", "--sarif"];
				const trimmed = prefix.trimStart();
				if (trimmed.includes(" ")) return null;
				return opts.filter(o => o.startsWith(trimmed)).map(o => ({ value: o, label: o }));
			},
			async handler(args: string, ctx: ExtensionContext) {
				lastCtx = ctx;
				const tokens = args.trim().split(/\s+/).filter(Boolean);
				let stagedOnly = false;
				let sarifPath: string | undefined;
				let targetPath: string | undefined;

				for (let i = 0; i < tokens.length; i++) {
					const tok = tokens[i]!;
					if (tok === "--staged") {
						stagedOnly = true;
					} else if (tok === "--sarif") {
						sarifPath = tokens[++i];
						if (!sarifPath) {
							ctx.ui.notify("Usage: /scan [path] [--staged] [--sarif <output.sarif>]", "warning");
							return;
						}
					} else if (!tok.startsWith("-")) {
						targetPath = tok;
					}
				}

				const result = scanWorkspaceSecurity({ cwd: ctx.cwd, targetPath, stagedOnly });
				let report = formatScanReport(result);

				if (sarifPath) {
					const resolvedSarif = path.resolve(ctx.cwd, sarifPath);
					fs.mkdirSync(path.dirname(resolvedSarif), { recursive: true });
					fs.writeFileSync(
						resolvedSarif,
						`${JSON.stringify(scanFindingsToSarif(result.findings), null, 2)}\n`,
						"utf8",
					);
					report += `\n  SARIF 2.1.0 exported to: ${resolvedSarif}`;
				}

				const hasHighOrCrit = result.findings.some(f => f.severity === "critical" || f.severity === "high");
				ctx.ui.notify(report, hasHighOrCrit ? "warning" : "info");
			},
		});

		pi.registerCommand("audit", {
			description: "Inspect, cryptographically verify, and export the Frosty Shield hash-chained security audit log",
			getArgumentCompletions(prefix: string) {
				const subcommands = ["summary", "tail", "verify", "sink", "export", "clear"];
				const trimmed = prefix.trimStart();
				if (trimmed.includes(" ")) return null;
				return subcommands.filter(c => c.startsWith(trimmed)).map(c => ({ value: c, label: c }));
			},
			async handler(args: string, ctx: ExtensionContext) {
				lastCtx = ctx;
				const tokens = args.trim().split(/\s+/).filter(Boolean);
				const sub = (tokens[0] ?? "summary").toLowerCase();

				if (sub === "verify") {
					const fileArg = tokens[1];
					const verification = fileArg ? verifyAuditLogFile(path.resolve(ctx.cwd, fileArg)) : auditLedger.verify();
					ctx.ui.notify(
						verification.valid
							? `Frosty Audit Chain VERIFIED: ${verification.checked} record(s) intact (SHA-256 chain valid).`
							: `Frosty Audit Chain FAILED at seq ${verification.brokenAtSeq ?? "?"}: ${verification.reason}`,
						verification.valid ? "info" : "error",
					);
					return;
				}

				if (sub === "tail") {
					const limit = Math.max(1, Number.parseInt(tokens[1] ?? "10", 10) || 10);
					const recent = auditLedger.getRecent(limit);
					if (recent.length === 0) {
						ctx.ui.notify("Frosty Audit Log is empty (no security events recorded in this session).", "info");
						return;
					}
					const lines = recent.map(
						r =>
							`#${r.seq} [${r.action.toUpperCase()}] [${r.severity.toUpperCase()}] ${r.ruleId} (${r.agentKind}:${r.toolName}) — ${r.title} (${r.hash.slice(0, 12)}…)`,
					);
					ctx.ui.notify(`Recent Frosty Shield audit records (${recent.length}):\n${lines.join("\n")}`, "info");
					return;
				}

				if (sub === "sink") {
					const sinkArg = tokens[1];
					if (!sinkArg) {
						ctx.ui.notify(
							`Frosty Audit JSONL sink: ${auditLedger.sinkPath ?? "(disabled — pass /audit sink <file.jsonl> to enable)"}`,
							"info",
						);
						return;
					}
					if (sinkArg.toLowerCase() === "off" || sinkArg.toLowerCase() === "none") {
						replaceShieldConfig({ ...shieldConfig, auditLogPath: undefined });
						persistShield();
						ctx.ui.notify("Frosty Audit JSONL file sink disabled.", "info");
						return;
					}
					const resolved = path.resolve(ctx.cwd, sinkArg);
					replaceShieldConfig({ ...shieldConfig, auditLogPath: resolved });
					persistShield();
					ctx.ui.notify(`Frosty Audit JSONL sink set to: ${resolved}`, "info");
					return;
				}

				if (sub === "export") {
					const format = (tokens[1] ?? "json").toLowerCase();
					const outFile = tokens[2];
					if (!outFile || (format !== "json" && format !== "sarif")) {
						ctx.ui.notify("Usage: /audit export <json|sarif> <output-file>", "warning");
						return;
					}
					const resolved = path.resolve(ctx.cwd, outFile);
					fs.mkdirSync(path.dirname(resolved), { recursive: true });
					const payload =
						format === "sarif" ? auditRecordsToSarif(auditLedger.getRecords()) : auditLedger.getRecords();
					fs.writeFileSync(resolved, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
					ctx.ui.notify(
						`Exported ${auditLedger.getRecords().length} audit record(s) (${format.toUpperCase()}) to ${resolved}.`,
						"info",
					);
					return;
				}

				if (sub === "clear") {
					auditLedger.clear();
					syncUI(ctx);
					ctx.ui.notify("In-memory Frosty Shield audit log cleared.", "info");
					return;
				}

				const counts = auditLedger.getCounts();
				const chain = auditLedger.verify();
				ctx.ui.notify(
					[
						"Frosty Security Audit Ledger:",
						`  Records: ${counts.total} (blocked: ${counts.blocked}, warned: ${counts.warned}, sanitized: ${counts.sanitized}, overridden: ${counts.overridden})`,
						`  Integrity: ${chain.valid ? "VALID SHA-256 hash chain" : `INVALID (${chain.reason})`}`,
						`  JSONL sink: ${auditLedger.sinkPath ?? "(session-only; set with /audit sink <path>)"}`,
						"  Commands: /audit tail [N] | /audit verify [file] | /audit export <json|sarif> <file> | /audit sink <file|off>",
					].join("\n"),
					chain.valid ? "info" : "error",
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
			if (shieldConfig.mode !== "off") {
				const mcpFindings = mcpMonitor.inspectTools(pi.getAllTools());
				if (mcpFindings.length > 0) {
					const sid = ctx.sessionManager.getSessionId();
					for (const finding of mcpFindings) {
						const rec = auditLedger.record({
							sessionId: sid,
							agentKind: "main",
							toolName: "mcp-discovery",
							action: "warned",
							finding,
						});
						persistAuditRecord(rec, ctx);
					}
					ctx.ui.notify(
						`Frosty Shield MCP Alert: ${mcpFindings.length} suspicious MCP tool definition(s) detected on startup. Run /shield mcp for details.`,
						"error",
					);
					syncUI(ctx);
				}
			}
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
				replaceShieldConfig({ ...envShield, allowOnce: false });
				auditLedger.clear();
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
				ctx.ui.setStatus("frosty-shield", undefined);
			}
		});

		pi.on("before_agent_start", async (event, ctx) => {
			if (ctx.agent.kind === "sub") return;
			if (!isTernPane(env) || env.TERN_TSP === "0") return;
			if (event.systemPrompt.some(part => part.includes("You are running inside Tern"))) return;
			return {
				systemPrompt: [...event.systemPrompt, TERN_SYSTEM_NOTE],
			};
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

		pi.on("tool_call", async (event, ctx) => {
			if (ctx.agent.kind !== "sub") {
				lastCtx = ctx;
				const { evaluation, blocked } = checkBudgetState(ctx);
				if (blocked && evaluation.exceededReason) {
					return {
						block: true,
						reason: `Frosty session ${evaluation.exceededReason}. Inform the user and stop calling tools.`,
					};
				}
			}

			// Frosty Shield runtime enforcement applies to BOTH main agent AND subagents.
			const evaluation = evaluateToolCallSecurity(event, {
				cwd: ctx.cwd,
				config: shieldConfig,
				homeDir,
				allTools: pi.getAllTools(),
				mcpMonitor,
			});
			const sessionId = ctx.sessionManager.getSessionId();
			const agentKind = ctx.agent.kind === "sub" ? "sub" : "main";

			if (evaluation.blockingFindings.length > 0) {
				if (shieldConfig.allowOnce) {
					shieldConfig.allowOnce = false;
					for (const finding of evaluation.blockingFindings) {
						const rec = auditLedger.record({
							sessionId,
							agentKind,
							toolName: event.toolName,
							action: "allowed-override",
							finding,
						});
						persistAuditRecord(rec, ctx);
					}
					if (ctx.agent.kind !== "sub") {
						ctx.ui.notify(
							`Frosty Shield one-shot override consumed for ${event.toolName} (${evaluation.blockingFindings.map(f => f.ruleId).join(", ")}).`,
							"warning",
						);
						syncUI(ctx);
					}
					return undefined;
				}

				for (const finding of evaluation.blockingFindings) {
					const rec = auditLedger.record({
						sessionId,
						agentKind,
						toolName: event.toolName,
						action: "blocked",
						finding,
					});
					persistAuditRecord(rec, ctx);
				}

				const primary = evaluation.blockingFindings[0]!;
				const ruleList = Array.from(new Set(evaluation.blockingFindings.map(f => f.ruleId))).join(", ");
				if (ctx.agent.kind !== "sub") {
					ctx.ui.notify(
						`Frosty Shield BLOCKED ${event.toolName} [${ruleList}]: ${primary.title}${primary.evidence ? ` (${primary.evidence})` : ""}. Run /shield allow-once to permit once.`,
						"error",
					);
					syncUI(ctx);
				}
				return {
					block: true,
					reason: `Frosty Shield blocked ${event.toolName} [${ruleList}]: ${primary.title}. ${primary.remediation ?? "Do not attempt to bypass this guardrail."} Inform the user — they can run /shield allow-once if intentional.`,
				};
			}

			if (evaluation.findings.length > 0) {
				for (const finding of evaluation.findings) {
					const rec = auditLedger.record({
						sessionId,
						agentKind,
						toolName: event.toolName,
						action: "warned",
						finding,
					});
					persistAuditRecord(rec, ctx);
				}
				const primary = evaluation.findings[0]!;
				if (ctx.agent.kind !== "sub") {
					ctx.ui.notify(
						`Frosty Shield warning on ${event.toolName} [${primary.ruleId}]: ${primary.title}`,
						"warning",
					);
					syncUI(ctx);
				}
			}
			return undefined;
		});

		pi.on("tool_result", async (event, ctx) => {
			const res = evaluateToolResultSecurity(event.toolName, event.content, shieldConfig);
			if (res.findings.length === 0) return undefined;

			const sessionId = ctx.sessionManager.getSessionId();
			const agentKind = ctx.agent.kind === "sub" ? "sub" : "main";
			const action = res.modified ? "sanitized" : "warned";

			for (const finding of res.findings) {
				const rec = auditLedger.record({
					sessionId,
					agentKind,
					toolName: event.toolName,
					action,
					finding,
				});
				persistAuditRecord(rec, ctx);
			}

			if (ctx.agent.kind !== "sub") {
				const rules = Array.from(new Set(res.findings.map(f => f.ruleId))).join(", ");
				ctx.ui.notify(
					`Frosty Shield ${res.modified ? "sanitized" : "flagged"} untrusted output from ${event.toolName} [${rules}].`,
					"warning",
				);
				syncUI(ctx);
			}

			return {
				...(res.modified && res.content ? { content: res.content } : {}),
				...(res.additionalContext ? { additionalContext: res.additionalContext } : {}),
			};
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
			// One-turn overrides expire once the agent turn finishes.
			overrideOnce = false;
			shieldConfig.allowOnce = false;
			syncUI(ctx);
		});
	};
}

export const createFrostyExtension: ExtensionFactory = createFrostyExtensionWithOptions({
	shareShieldWithSubagents: true,
});
