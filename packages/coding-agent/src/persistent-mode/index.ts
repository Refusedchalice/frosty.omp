/**
 * Persistent mode for frosty.omp — adapted from MiaAI-Lab/omp-persistent-mode (MIT).
 *
 * Keeps a lead agent working toward one objective across rounds until it
 * finishes, stops, pauses, hits consecutive errors / max-tokens / cancellation /
 * budget limit, or exhausts its round or wall-clock budget. Supports parallel
 * read-only specialists & independent review (`persistent_team`) and
 * interruptible waits (`persistent_wait`).
 *
 * Upstream credit: https://github.com/MiaAI-Lab/omp-persistent-mode (MIT)
 * Original inspiration: https://github.com/Matthew-Laplace/dsh-persistent-mode (MIT)
 */

import type { ExtensionAPI, ExtensionFactory } from "../extensibility/extensions";
import { rest, withActivity } from "./activity";
import { loadPersistentConfig } from "./config";
import { assertOmpTeamRuntime, createOmpWorkerRunner, type OmpTeamHost } from "./omp-team-runner";
import {
	createIdleState,
	formatStatusLine,
	nextRoundDecision,
	renderRoundPrompt,
	renderStatus,
	restorePersistedState,
	serializeState,
} from "./state";
import { runTeam, teamGuard } from "./team";
import type { PersistentConfig, PersistentRunState, PersistentStatus, TeamTask, WorkerRunner } from "./types";

export const PERSISTENT_STATE_ENTRY_TYPE = "omp-persistent-mode:state";

export const PERSISTENT_TOOL_NAMES = new Set<string>([
	"persistent_start",
	"persistent_team",
	"persistent_wait",
	"persistent_pause",
	"persistent_resume",
	"persistent_status",
	"persistent_finish",
	"persistent_stop",
]);

/**
 * Module-level active worker registry shared across in-thread child sessions
 * so `tool_call` hooks on spawned specialists record `denied_tools` directly
 * against the parent's active worker entry.
 */
const activeWorkers = new Map<string, Set<string>>();

/** Sessions currently holding an active persistent run (queried by `/lean`). */
const activePersistentSessions = new Set<string>();

/** Optional budget gates registered by host guardrails (e.g. frosty `/budget`). */
type PersistentBudgetGate = (sessionId: string | undefined) => string | undefined;
const budgetGates = new Set<PersistentBudgetGate>();

/** Register a callback checked before each autonomous persistent round. */
export function registerPersistentBudgetGate(gate: PersistentBudgetGate): () => void {
	budgetGates.add(gate);
	return () => {
		budgetGates.delete(gate);
	};
}

/** Whether a session currently has an active persistent mode run. */
export function isPersistentRunActive(sessionId?: string): boolean {
	if (!sessionId) return activePersistentSessions.size > 0;
	return activePersistentSessions.has(sessionId);
}

/** Minimal structural types matching OMP's ExtensionAPI/ExtensionContext so unit tests can mock lightly. */
interface ExtensionUI {
	notify?: (message: string, level?: "info" | "warning" | "error") => void;
	setStatus?: (key: string, text: string | undefined) => void;
}

interface SessionEntryLike {
	type?: string;
	customType?: string;
	data?: unknown;
	attribution?: string;
	message?: {
		role?: string;
		attribution?: string;
		stopReason?: string;
		timestamp?: number;
	};
}

interface ExtensionContextLike {
	cwd: string;
	hasUI?: boolean;
	ui?: ExtensionUI;
	model?: { provider: string; id: string };
	modelRegistry?: unknown;
	agent?: { kind: "main" | "sub"; id: string; name: string; depth: number; parentId?: string };
	hasPendingMessages?: () => boolean;
	sessionManager?: {
		getSessionId?: () => string;
		getBranch?: () => SessionEntryLike[];
	};
}

interface ExtensionAPILike {
	zod: {
		object: (shape: Record<string, unknown>) => unknown;
		string: () => { describe: (d: string) => unknown; optional: () => { describe: (d: string) => unknown } };
		number: () => {
			describe: (d: string) => unknown;
			optional: () => { describe: (d: string) => unknown };
		};
		array: (item: unknown) => { describe: (d: string) => unknown };
	};
	pi?: {
		runSubprocess?: OmpTeamHost["runSubprocess"];
		settings?: unknown;
	};
	logger?: {
		debug?: (msg: string, meta?: Record<string, unknown>) => void;
		warn?: (msg: string, meta?: Record<string, unknown>) => void;
	};
	setLabel?: (label: string) => void;
	on: (event: string, handler: (...args: any[]) => any) => void;
	registerTool: (definition: Record<string, unknown>) => void;
	registerCommand: (
		name: string,
		options: {
			description?: string;
			getArgumentCompletions?: (prefix: string) => Array<{ value: string; label?: string }> | null;
			handler: (args: string, ctx: ExtensionContextLike) => Promise<void> | void;
		},
	) => void;
	appendEntry?: (customType: string, data?: unknown) => void;
	sendUserMessage?: (
		content: string,
		options?: { deliverAs?: "steer" | "followUp" | "aside"; attribution?: "user" | "agent" },
	) => Promise<void>;
	getActiveTools?: () => string[];
	setActiveTools?: (toolNames: string[]) => Promise<void>;
}

export interface PersistentExtensionOptions {
	config?: PersistentConfig;
	createWorkerRunner?: (ctx: ExtensionContextLike) => WorkerRunner;
	assertTeamRuntime?: (ctx: ExtensionContextLike) => void;
	waitPollIntervalMs?: number;
}

/** Parse `/persistent start [--rounds N] [--minutes M] [--agents K] <objective>` arguments. */
export function parseStartCommandArgs(raw: string): {
	objective: string;
	maxRounds?: number;
	maxMinutes?: number;
	maxAgents?: number;
} {
	const tokens = raw.trim().split(/\s+/).filter(Boolean);
	let maxRounds: number | undefined;
	let maxMinutes: number | undefined;
	let maxAgents: number | undefined;
	const objectiveTokens: string[] = [];

	let i = 0;
	while (i < tokens.length) {
		const token = tokens[i];
		if ((token === "--rounds" || token === "-r") && i + 1 < tokens.length) {
			maxRounds = Number(tokens[i + 1]);
			i += 2;
			continue;
		}
		if (token.startsWith("--rounds=")) {
			maxRounds = Number(token.slice("--rounds=".length));
			i += 1;
			continue;
		}
		if ((token === "--minutes" || token === "-m") && i + 1 < tokens.length) {
			maxMinutes = Number(tokens[i + 1]);
			i += 2;
			continue;
		}
		if (token.startsWith("--minutes=")) {
			maxMinutes = Number(token.slice("--minutes=".length));
			i += 1;
			continue;
		}
		if ((token === "--agents" || token === "-a") && i + 1 < tokens.length) {
			maxAgents = Number(tokens[i + 1]);
			i += 2;
			continue;
		}
		if (token.startsWith("--agents=")) {
			maxAgents = Number(token.slice("--agents=".length));
			i += 1;
			continue;
		}
		objectiveTokens.push(...tokens.slice(i));
		break;
	}

	return {
		objective: objectiveTokens.join(" ").trim(),
		maxRounds,
		maxMinutes,
		maxAgents,
	};
}

/**
 * Determine whether the current turn was initiated by a direct human message.
 * Rejects subagents and automated `session-stop-continuation` turns.
 */
function hasDirectHumanTurn(
	ctx: ExtensionContextLike,
	inPersistentContinuation: boolean,
	seenHumanTurn: boolean,
): boolean {
	if (ctx.agent && (ctx.agent.kind !== "main" || ctx.agent.depth > 0)) {
		return false;
	}
	if (inPersistentContinuation) {
		return false;
	}

	const branch = ctx.sessionManager?.getBranch?.();
	if (Array.isArray(branch) && branch.length > 0) {
		for (let i = branch.length - 1; i >= 0; i -= 1) {
			const entry = branch[i];
			if (!entry) continue;
			if (entry.type === "custom_message") {
				if (entry.customType === "session-stop-continuation" || entry.attribution === "agent") {
					return false;
				}
				if (entry.attribution === "user") {
					return true;
				}
				continue;
			}
			if (entry.type === "message" && entry.message) {
				if (entry.message.role === "user") {
					return entry.message.attribution !== "agent";
				}
			}
		}
	}

	return seenHumanTurn;
}

/** Create the OMP persistent-mode extension factory (supports DI overrides for testing). */
export function createPersistentModeExtension(overrides?: PersistentExtensionOptions) {
	return function persistentModeExtension(pi: ExtensionAPILike): void {
		const z = pi.zod;
		pi.setLabel?.("Persistent Mode");

		let config: PersistentConfig = overrides?.config ?? loadPersistentConfig();
		let state: PersistentRunState = createIdleState(config);
		let inPersistentContinuation = false;
		let seenHumanTurn = false;
		let lastProcessedAbortTimestamp: number | undefined;
		let trackedSessionId: string | undefined;

		function updateActiveRegistry(ctx?: ExtensionContextLike): void {
			const sid = ctx?.sessionManager?.getSessionId?.() ?? trackedSessionId;
			if (sid && sid !== trackedSessionId) {
				if (trackedSessionId) activePersistentSessions.delete(trackedSessionId);
				trackedSessionId = sid;
			}
			if (trackedSessionId) {
				if (state.status === "active") activePersistentSessions.add(trackedSessionId);
				else activePersistentSessions.delete(trackedSessionId);
			}
		}

		function refreshConfig(cwd?: string): void {
			if (!overrides?.config) {
				config = loadPersistentConfig({ cwd });
			}
		}

		function syncStatusUI(ctx: ExtensionContextLike | undefined): void {
			updateActiveRegistry(ctx);
			ctx?.ui?.setStatus?.("persistent-mode", formatStatusLine(state));
		}

		function persistState(): void {
			try {
				pi.appendEntry?.(PERSISTENT_STATE_ENTRY_TYPE, serializeState(state));
			} catch {
				// Ignore persistence errors in ephemeral/in-memory sessions.
			}
		}

		function settle(status: PersistentStatus, reason: string | undefined, ctx?: ExtensionContextLike): void {
			state.status = status;
			state.reason = reason;
			state.inflight = undefined;
			state.activity?.controller.abort();
			inPersistentContinuation = false;
			persistState();
			syncStatusUI(ctx);
		}

		function restoreFromBranch(ctx: ExtensionContextLike): void {
			state.activity?.controller.abort();
			inPersistentContinuation = false;
			seenHumanTurn = false;
			lastProcessedAbortTimestamp = undefined;

			const branch = ctx.sessionManager?.getBranch?.() ?? [];
			let latestSnapshot: unknown;
			for (const entry of branch) {
				if (entry?.type === "custom" && entry.customType === PERSISTENT_STATE_ENTRY_TYPE) {
					latestSnapshot = entry.data;
				}
			}
			state = restorePersistedState(latestSnapshot, config);
			syncStatusUI(ctx);
		}

		function requireLead(ctx: ExtensionContextLike): void {
			if (ctx.agent && (ctx.agent.kind !== "main" || ctx.agent.depth > 0)) {
				throw new Error("Only the lead agent can use persistent mode tools");
			}
		}

		function requireHumanTurn(ctx: ExtensionContextLike): void {
			if (ctx.agent && (ctx.agent.kind !== "main" || ctx.agent.depth > 0)) {
				throw new Error("Only the lead can start or resume persistent mode");
			}
			if (!hasDirectHumanTurn(ctx, inPersistentContinuation, seenHumanTurn)) {
				throw new Error("Requires a direct human message in the current turn");
			}
		}

		function checkTeamRuntime(ctx: ExtensionContextLike): void {
			if (overrides?.assertTeamRuntime) {
				overrides.assertTeamRuntime(ctx);
				return;
			}
			if (overrides?.createWorkerRunner) {
				return;
			}
			assertOmpTeamRuntime({
				runSubprocess: pi.pi?.runSubprocess,
				settings: pi.pi?.settings,
			});
		}

		function resolveWorkerRunner(ctx: ExtensionContextLike): WorkerRunner {
			if (overrides?.createWorkerRunner) {
				return overrides.createWorkerRunner(ctx);
			}
			return createOmpWorkerRunner(
				{
					runSubprocess: pi.pi?.runSubprocess,
					settings: pi.pi?.settings,
				},
				ctx,
				{ teamModel: config.teamModel },
			);
		}

		function startRun(
			params: {
				objective: string;
				max_rounds?: number;
				max_minutes?: number;
				max_agents?: number;
			},
			ctx: ExtensionContextLike,
			enforceHumanTurn: boolean,
		): string {
			requireLead(ctx);
			if (state.status === "active" || state.activity) {
				throw new Error("A persistent run is already active");
			}
			if (enforceHumanTurn) {
				requireHumanTurn(ctx);
			}

			refreshConfig(ctx.cwd);

			const objective = typeof params.objective === "string" ? params.objective : "";
			const rounds = params.max_rounds ?? config.defaultMaxRounds;
			const minutes = params.max_minutes ?? config.defaultMaxMinutes;
			const agents = params.max_agents ?? 0;

			if (!objective.trim()) {
				throw new Error("An objective is required");
			}
			if (
				!Number.isSafeInteger(rounds) ||
				rounds < 1 ||
				!(minutes > 0) ||
				!Number.isFinite(minutes * 60_000) ||
				!Number.isSafeInteger(agents) ||
				agents < 0
			) {
				throw new Error("Invalid persistent budget");
			}

			if (agents > 0) {
				checkTeamRuntime(ctx);
			}

			state.objective = objective;
			state.status = "active";
			state.rounds = 0;
			state.maxRounds = rounds;
			state.maxMinutes = minutes;
			state.maxConsecutiveErrors = config.maxConsecutiveErrors;
			state.maxAgents = agents;
			state.agentsUsed = 0;
			state.maxParallelAgents = config.maxParallelAgents;
			state.lastBatch = undefined;
			state.startedAt = Date.now();
			state.consecutiveErrors = 0;
			state.reason = undefined;
			state.inflight = undefined;
			inPersistentContinuation = false;

			persistState();
			syncStatusUI(ctx);
			return renderStatus(state);
		}

		function textResult(text: string, details?: unknown) {
			return {
				content: [{ type: "text", text }],
				...(details !== undefined ? { details } : {}),
			};
		}

		// =========================================================================
		// Tool Registrations (matching omp-persistent-mode's 8-tool surface)
		// =========================================================================

		pi.registerTool({
			name: "persistent_start",
			label: "Persistent Start",
			loadMode: "essential",
			approval: "read",
			description:
				"Start continuous work only on a direct user request. Continue across idle turns until verified, stopped or out of budget. Set max_agents only for explicitly requested team work. The lead owns all changes and verification.",
			parameters: z.object({
				objective: z
					.string()
					.describe("The concrete end state to reach. Include acceptance evidence the rounds must produce."),
				max_rounds: z
					.number()
					.optional()
					.describe("Round cap. Defaults to the configured setting; use a small number for exploratory work."),
				max_minutes: z
					.number()
					.optional()
					.describe("Wall-clock cap in minutes. Defaults to the configured setting."),
				max_agents: z
					.number()
					.optional()
					.describe(
						"Total persistent_team worker attempts for this run. Omit or set 0 for solo work. Reserve an attempt for independent review if requested.",
					),
			}),
			async execute(
				_toolCallId: string,
				params: { objective: string; max_rounds?: number; max_minutes?: number; max_agents?: number },
				_signal: AbortSignal | undefined,
				_onUpdate: unknown,
				ctx: ExtensionContextLike,
			) {
				const json = startRun(params, ctx, true);
				return textResult(json, JSON.parse(json));
			},
		});

		pi.registerTool({
			name: "persistent_team",
			label: "Persistent Team",
			loadMode: "essential",
			approval: "read",
			description:
				"Run independent read-only specialists concurrently in an opted-in persistent run. Include paths and scope in each assignment. Waits for all results. Check failures and verify evidence yourself. Use a fresh reviewer after changes. Do not poll or duplicate the assignments.",
			parameters: z.object({
				tasks: z
					.array(
						z.object({
							role: z.string().describe("Distinct specialist or reviewer label."),
							task: z.string().describe("Self-contained read-only scope, question and evidence required."),
						}),
					)
					.describe("One assignment per role, within the reported parallel and total budgets."),
			}),
			async execute(
				_toolCallId: string,
				params: { tasks: TeamTask[] },
				signal: AbortSignal | undefined,
				onUpdate:
					| ((partial: { content: Array<{ type: "text"; text: string }>; details?: unknown }) => void)
					| undefined,
				ctx: ExtensionContextLike,
			) {
				requireLead(ctx);
				if (!state.maxAgents) {
					throw new Error("Team work was not enabled at start");
				}
				const runner = resolveWorkerRunner(ctx);
				const liveStatuses = new Map<string, string>();
				let batch;
				try {
					batch = await withActivity(state, "team", signal, async combinedSignal => {
						syncStatusUI(ctx);
						return runTeam(runner, state, params.tasks, activeWorkers, combinedSignal, update => {
							const toolSuffix = update.currentTool ? ` (${update.currentTool})` : "";
							liveStatuses.set(update.role, `${update.status}${toolSuffix}`);
							const summary = [...liveStatuses.entries()].map(([role, st]) => `${role}: ${st}`).join(" | ");
							onUpdate?.({
								content: [{ type: "text", text: `Running specialists: ${summary}` }],
								details: { workers: Object.fromEntries(liveStatuses) },
							});
						});
					});
				} finally {
					persistState();
					syncStatusUI(ctx);
				}

				if (batch.reports.some(r => r.cleanup_failed)) {
					settle("paused", "worker-cleanup-failed", ctx);
				}

				const json = JSON.stringify(batch);
				return textResult(json, batch);
			},
		});

		pi.registerTool({
			name: "persistent_wait",
			label: "Persistent Wait",
			loadMode: "essential",
			approval: "read",
			description:
				"Rest before rechecking external work. Wakes on inbox input or timer. No model polling. Check the actual job again afterwards.",
			parameters: z.object({
				seconds: z.number().describe("Positive whole seconds to wait within the run budget."),
				reason: z.string().describe("What is pending and what to check next."),
			}),
			async execute(
				_toolCallId: string,
				params: { seconds: number; reason: string },
				signal: AbortSignal | undefined,
				onUpdate:
					| ((partial: { content: Array<{ type: "text"; text: string }>; details?: unknown }) => void)
					| undefined,
				ctx: ExtensionContextLike,
			) {
				requireLead(ctx);
				onUpdate?.({
					content: [{ type: "text", text: `Waiting up to ${params.seconds}s: ${params.reason}` }],
					details: { seconds: params.seconds, reason: params.reason },
				});
				let result;
				try {
					result = await withActivity(state, "waiting", signal, async (combinedSignal, activity) => {
						syncStatusUI(ctx);
						return rest(
							() => Boolean(ctx.hasPendingMessages?.()),
							params.seconds,
							params.reason,
							combinedSignal,
							activity,
							overrides?.waitPollIntervalMs !== undefined
								? { pollIntervalMs: overrides.waitPollIntervalMs }
								: undefined,
						);
					});
				} finally {
					persistState();
					syncStatusUI(ctx);
				}
				const json = JSON.stringify(result);
				return textResult(json, result);
			},
		});

		pi.registerTool({
			name: "persistent_pause",
			label: "Persistent Pause",
			loadMode: "essential",
			approval: "read",
			description: "Pause automatic rounds without discarding the objective. The wall clock keeps running.",
			parameters: z.object({
				reason: z.string().describe("Why pause and where to resume."),
			}),
			async execute(
				_toolCallId: string,
				params: { reason: string },
				_signal: AbortSignal | undefined,
				_onUpdate: unknown,
				ctx: ExtensionContextLike,
			) {
				requireLead(ctx);
				if (state.status !== "active" || !params.reason.trim()) {
					throw new Error("Requires an active run and a reason");
				}
				settle("paused", params.reason, ctx);
				const json = renderStatus(state);
				return textResult(json, JSON.parse(json));
			},
		});

		pi.registerTool({
			name: "persistent_resume",
			label: "Persistent Resume",
			loadMode: "essential",
			approval: "read",
			description:
				"Resume a paused run on direct human request. Preserve the original objective and remaining budgets.",
			parameters: z.object({}),
			async execute(
				_toolCallId: string,
				_params: Record<string, never>,
				_signal: AbortSignal | undefined,
				_onUpdate: unknown,
				ctx: ExtensionContextLike,
			) {
				requireHumanTurn(ctx);
				if (state.status !== "paused" || state.activity) {
					throw new Error("Requires a paused run");
				}
				if (state.rounds >= state.maxRounds || Date.now() >= state.startedAt + state.maxMinutes * 60_000) {
					throw new Error("Budget exhausted. Request a new run from the user.");
				}
				state.status = "active";
				state.consecutiveErrors = 0;
				state.reason = undefined;
				inPersistentContinuation = false;
				persistState();
				syncStatusUI(ctx);
				const json = renderStatus(state);
				return textResult(json, JSON.parse(json));
			},
		});

		pi.registerTool({
			name: "persistent_status",
			label: "Persistent Status",
			loadMode: "essential",
			approval: "read",
			description:
				"Read the persistent mode run for this session: status, objective, round progress, and remaining budget.",
			parameters: z.object({}),
			async execute(
				_toolCallId: string,
				_params: Record<string, never>,
				_signal: AbortSignal | undefined,
				_onUpdate: unknown,
				ctx: ExtensionContextLike,
			) {
				requireLead(ctx);
				const json = renderStatus(state);
				return textResult(json, JSON.parse(json));
			},
		});

		pi.registerTool({
			name: "persistent_finish",
			label: "Persistent Finish",
			loadMode: "essential",
			approval: "read",
			description:
				"End the active persistent run because the objective is achieved and verified. Report evidence in the summary. The run stops after the current turn.",
			parameters: z.object({
				summary: z.string().describe("What was achieved and how it was verified."),
			}),
			async execute(
				_toolCallId: string,
				params: { summary: string },
				_signal: AbortSignal | undefined,
				_onUpdate: unknown,
				ctx: ExtensionContextLike,
			) {
				requireLead(ctx);
				if (state.status !== "active" || state.activity || !params.summary.trim()) {
					throw new Error("Finishing requires an active run, no pending activity and a verification summary");
				}
				settle("done", `finished: ${params.summary}`, ctx);
				const json = renderStatus(state);
				return textResult(json, JSON.parse(json));
			},
		});

		pi.registerTool({
			name: "persistent_stop",
			label: "Persistent Stop",
			loadMode: "essential",
			approval: "read",
			description:
				"Stop the active persistent run without claiming the objective is complete, for example when a decision needs the user or the remaining work is out of scope.",
			parameters: z.object({
				reason: z.string().describe("Why the run stops and what the user must decide or do next."),
			}),
			async execute(
				_toolCallId: string,
				params: { reason: string },
				_signal: AbortSignal | undefined,
				_onUpdate: unknown,
				ctx: ExtensionContextLike,
			) {
				requireLead(ctx);
				if (state.status !== "active" && state.status !== "paused") {
					throw new Error("no persistent run to stop");
				}
				settle("stopped", params.reason, ctx);
				const json = renderStatus(state);
				return textResult(json, JSON.parse(json));
			},
		});

		// =========================================================================
		// Interactive Slash Command: /persistent
		// =========================================================================

		pi.registerCommand("persistent", {
			description:
				"Control persistent mode (status | start [--rounds N] [--minutes M] [--agents K] <objective> | pause | resume | stop)",
			getArgumentCompletions(prefix: string) {
				const subcommands = ["status", "start", "pause", "resume", "stop"];
				const trimmed = prefix.trimStart();
				if (trimmed.includes(" ")) return null;
				return subcommands.filter(cmd => cmd.startsWith(trimmed)).map(cmd => ({ value: cmd, label: cmd }));
			},
			async handler(args: string, ctx: ExtensionContextLike) {
				const trimmed = args.trim();
				const spaceIdx = trimmed.indexOf(" ");
				const sub = (spaceIdx === -1 ? trimmed : trimmed.slice(0, spaceIdx)).toLowerCase() || "status";
				const restArgs = spaceIdx === -1 ? "" : trimmed.slice(spaceIdx + 1).trim();

				if (sub === "status") {
					ctx.ui?.notify?.(renderStatus(state), "info");
					return;
				}

				if (sub === "start") {
					const parsed = parseStartCommandArgs(restArgs);
					if (!parsed.objective) {
						ctx.ui?.notify?.(
							"Usage: /persistent start [--rounds N] [--minutes M] [--agents K] <objective>",
							"warning",
						);
						return;
					}
					try {
						startRun(
							{
								objective: parsed.objective,
								max_rounds: parsed.maxRounds,
								max_minutes: parsed.maxMinutes,
								max_agents: parsed.maxAgents,
							},
							ctx,
							false,
						);
					} catch (error) {
						ctx.ui?.notify?.(error instanceof Error ? error.message : String(error), "error");
						return;
					}
					ctx.ui?.notify?.(
						`Persistent mode started (${state.maxRounds} rounds, ${state.maxMinutes}m${state.maxAgents ? `, ${state.maxAgents} agents` : ""}).`,
						"info",
					);
					await pi.sendUserMessage?.(
						`Start working toward the active persistent mode objective: ${state.objective}. Use persistent_status if needed; do not call persistent_start again.`,
					);
					return;
				}

				if (sub === "pause") {
					if (state.status !== "active") {
						ctx.ui?.notify?.(`Cannot pause: persistent mode is ${state.status}.`, "warning");
						return;
					}
					settle("paused", restArgs || "paused by user", ctx);
					ctx.ui?.notify?.(`Persistent mode paused: ${state.reason}`, "info");
					return;
				}

				if (sub === "resume") {
					if (state.status !== "paused" || state.activity) {
						ctx.ui?.notify?.(`Cannot resume: persistent mode is ${state.status}.`, "warning");
						return;
					}
					if (state.rounds >= state.maxRounds || Date.now() >= state.startedAt + state.maxMinutes * 60_000) {
						ctx.ui?.notify?.("Budget exhausted. Start a new run with /persistent start.", "error");
						return;
					}
					state.status = "active";
					state.consecutiveErrors = 0;
					state.reason = undefined;
					inPersistentContinuation = false;
					persistState();
					syncStatusUI(ctx);
					ctx.ui?.notify?.("Persistent mode resumed.", "info");
					await pi.sendUserMessage?.(
						`Persistent mode has been resumed for objective: ${state.objective}. Continue making concrete progress.`,
					);
					return;
				}

				if (sub === "stop") {
					if (state.status !== "active" && state.status !== "paused") {
						ctx.ui?.notify?.("No active or paused persistent run to stop.", "warning");
						return;
					}
					settle("stopped", restArgs || "stopped by user", ctx);
					ctx.ui?.notify?.(`Persistent mode stopped: ${state.reason}`, "info");
					return;
				}

				ctx.ui?.notify?.("Usage: /persistent <status|start|pause|resume|stop>", "warning");
			},
		});

		// =========================================================================
		// Lifecycle & Guard Event Handlers
		// =========================================================================

		pi.on("session_start", async (_event: unknown, ctx: ExtensionContextLike) => {
			refreshConfig(ctx.cwd);
			if (ctx.agent?.kind === "sub") {
				const active = pi.getActiveTools?.() ?? [];
				const filtered = active.filter(name => !PERSISTENT_TOOL_NAMES.has(name));
				if (filtered.length !== active.length) {
					await pi.setActiveTools?.(filtered);
				}
				return;
			}
			restoreFromBranch(ctx);
		});

		pi.on("session_switch", async (event: { reason?: string }, ctx: ExtensionContextLike) => {
			if (ctx.agent?.kind === "sub") return;
			refreshConfig(ctx.cwd);
			if (event?.reason === "new") {
				state.activity?.controller.abort();
				state = createIdleState(config);
				inPersistentContinuation = false;
				seenHumanTurn = false;
				lastProcessedAbortTimestamp = undefined;
				syncStatusUI(ctx);
				return;
			}
			restoreFromBranch(ctx);
		});

		pi.on("session_branch", async (_event: unknown, ctx: ExtensionContextLike) => {
			if (ctx.agent?.kind === "sub") return;
			restoreFromBranch(ctx);
		});

		pi.on("session_tree", async (_event: unknown, ctx: ExtensionContextLike) => {
			if (ctx.agent?.kind === "sub") return;
			restoreFromBranch(ctx);
		});

		pi.on("session_clear", async (_event: unknown, ctx: ExtensionContextLike) => {
			if (ctx.agent?.kind === "sub") return;
			state.activity?.controller.abort();
			state = createIdleState(config);
			inPersistentContinuation = false;
			seenHumanTurn = false;
			lastProcessedAbortTimestamp = undefined;
			syncStatusUI(ctx);
		});

		pi.on("session_shutdown", async (_event: unknown, ctx: ExtensionContextLike) => {
			state.activity?.controller.abort();
			if (trackedSessionId) {
				activePersistentSessions.delete(trackedSessionId);
				trackedSessionId = undefined;
			}
			if (ctx?.agent?.kind !== "sub") {
				ctx?.ui?.setStatus?.("persistent-mode", undefined);
			}
		});

		pi.on("input", async (_event: unknown, ctx: ExtensionContextLike) => {
			if (ctx.agent?.kind === "sub") return;
			seenHumanTurn = true;
			inPersistentContinuation = false;
			state.activity?.wake?.();
		});

		pi.on("before_agent_start", async (event: { reason?: string; prompt?: string }, ctx: ExtensionContextLike) => {
			if (ctx.agent?.kind === "sub") return;
			if (event?.reason === "prompt") {
				seenHumanTurn = true;
				inPersistentContinuation = false;
			}
		});

		pi.on("tool_call", async (event: { toolName: string }, ctx: ExtensionContextLike) => {
			const reason = teamGuard(activeWorkers, {
				agentId: ctx.agent?.id,
				agentKind: ctx.agent?.kind,
				agentName: ctx.agent?.name,
				toolName: event.toolName,
			});
			if (reason) {
				return { block: true, reason };
			}
		});

		pi.on(
			"agent_end",
			async (
				event: {
					messages?: Array<{ role?: string; stopReason?: string; timestamp?: number }>;
					willContinue?: boolean;
				},
				ctx: ExtensionContextLike,
			) => {
				if (ctx.agent?.kind === "sub") return;
				if (state.status !== "active" || event?.willContinue) return;
				const messages = event?.messages ?? [];
				for (let i = messages.length - 1; i >= 0; i -= 1) {
					const msg = messages[i];
					if (msg?.role !== "assistant") continue;
					if (msg.stopReason === "aborted") {
						if (msg.timestamp !== undefined && msg.timestamp === lastProcessedAbortTimestamp) {
							return;
						}
						lastProcessedAbortTimestamp = msg.timestamp;
						settle("paused", "cancelled", ctx);
					}
					break;
				}
			},
		);

		pi.on(
			"session_stop",
			async (
				event: {
					last_assistant_message?: { role?: string; stopReason?: string; timestamp?: number };
					signal?: AbortSignal;
				},
				ctx: ExtensionContextLike,
			) => {
				if (ctx.agent?.kind === "sub") return;
				if (state.status !== "active" || state.activity) return;
				if (event?.signal?.aborted) {
					settle("paused", "cancelled", ctx);
					return;
				}

				const stopReason = event?.last_assistant_message?.stopReason;
				if (stopReason === "error") {
					state.consecutiveErrors += 1;
					if (state.consecutiveErrors >= state.maxConsecutiveErrors) {
						settle("paused", "error", ctx);
						return;
					}
				} else {
					state.consecutiveErrors = 0;
					if (stopReason === "length") {
						settle("paused", "max-tokens", ctx);
						return;
					}
					if (stopReason === "aborted") {
						lastProcessedAbortTimestamp = event?.last_assistant_message?.timestamp;
						settle("paused", "cancelled", ctx);
						return;
					}
				}

				// Check registered session budget gates (e.g. frosty `/budget` token/cost caps)
				// before launching another autonomous round.
				const sid = ctx.sessionManager?.getSessionId?.();
				for (const gate of budgetGates) {
					const blockReason = gate(sid);
					if (blockReason) {
						settle("paused", "budget-limit", ctx);
						ctx.ui?.notify?.(`Persistent mode paused: ${blockReason}`, "warning");
						return;
					}
				}

				if (ctx.hasPendingMessages?.()) {
					// Let queued human input run first; persistent mode resumes after that turn settles.
					syncStatusUI(ctx);
					return;
				}

				const round = state.rounds + 1;
				const decision = nextRoundDecision(state, round);
				if (decision !== undefined) {
					settle("paused", decision, ctx);
					return;
				}

				state.rounds = round;
				inPersistentContinuation = true;
				persistState();
				syncStatusUI(ctx);

				return {
					decision: "block" as const,
					reason: renderRoundPrompt(state, round),
				};
			},
		);
	};
}

const defaultPersistentModeExtension = createPersistentModeExtension();

/** Typed built-in extension factory registered in frosty.omp's SDK bootstrap. */
export const createBuiltinPersistentModeExtension: ExtensionFactory = (api: ExtensionAPI) => {
	defaultPersistentModeExtension(api as unknown as ExtensionAPILike);
};

export default defaultPersistentModeExtension;
