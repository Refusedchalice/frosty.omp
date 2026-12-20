import { buildSpecialistSystemPrompt, PERSISTENT_SPECIALIST_AGENT_NAME, READ_ONLY_TOOLS } from "./team";
import type { WorkerExecutionOutcome, WorkerExecutionRequest, WorkerRunner } from "./types";

/**
 * Minimal structural view of OMP's `ExtensionAPI` + `ExtensionContext` needed to
 * run read-only specialists via `pi.pi.runSubprocess`.
 */
export interface OmpTeamHost {
	runSubprocess?: (options: Record<string, unknown>) => Promise<{
		id: string;
		agent: string;
		exitCode: number;
		output: string;
		stderr: string;
		error?: string;
		aborted?: boolean;
		abortReason?: string;
	}>;
	settings?: unknown;
}

export interface OmpTeamContext {
	cwd: string;
	model?: { provider: string; id: string };
	modelRegistry?: unknown;
	agent?: { kind: "main" | "sub"; id: string; name: string; depth: number; parentId?: string };
	sessionManager?: {
		getSessionId?: () => string;
	};
}

/** Verify the OMP host exposes `runSubprocess` for team specialists. */
export function assertOmpTeamRuntime(host: OmpTeamHost): asserts host is Required<Pick<OmpTeamHost, "runSubprocess">> &
	OmpTeamHost {
	if (typeof host.runSubprocess !== "function") {
		throw new Error("Persistent teams require OMP's local subagent runner (runSubprocess) in this runtime");
	}
}

/**
 * Create a {@link WorkerRunner} backed by OMP's native `runSubprocess`.
 *
 * Each specialist starts with a fresh context and is strictly locked down to
 * read-only tools (`read`, `grep`, `glob`) with `restrictToolNames: true`,
 * `allowRestrictedExtensionTools: false`, `enableMCP: false`, `enableIrc: false`,
 * and `enableLsp: false`.
 */
export function createOmpWorkerRunner(
	host: OmpTeamHost,
	ctx: OmpTeamContext,
	options?: { teamModel?: string },
): WorkerRunner {
	assertOmpTeamRuntime(host);
	const runSubprocess = host.runSubprocess;
	const systemPrompt = buildSpecialistSystemPrompt();
	const readOnlyToolList = [...READ_ONLY_TOOLS];

	return async (request: WorkerExecutionRequest): Promise<WorkerExecutionOutcome> => {
		const parentModelPattern = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined;
		const modelOverride =
			options?.teamModel === "inherit"
				? parentModelPattern
				: options?.teamModel?.trim() || undefined;
		const modelRegistry = ctx.modelRegistry as { authStorage?: unknown } | undefined;
		const sessionId = ctx.sessionManager?.getSessionId?.();

		const result = await runSubprocess({
			cwd: ctx.cwd,
			agent: {
				name: PERSISTENT_SPECIALIST_AGENT_NAME,
				description: `Read-only persistent specialist (${request.role})`,
				systemPrompt,
				tools: readOnlyToolList,
				memory: false,
				source: "user",
			},
			task: request.prompt,
			description: request.role,
			index: request.index,
			id: request.workerId,
			restrictToolNames: true,
			allowRestrictedExtensionTools: false,
			enableMCP: false,
			enableIrc: false,
			enableLsp: false,
			modelRegistry: ctx.modelRegistry,
			...(modelRegistry?.authStorage ? { authStorage: modelRegistry.authStorage } : {}),
			...(host.settings ? { settings: host.settings } : {}),
			...(modelOverride ? { modelOverride } : {}),
			...(parentModelPattern ? { parentActiveModelPattern: parentModelPattern } : {}),
			...(ctx.model?.provider ? { parentActiveProvider: ctx.model.provider } : {}),
			...(ctx.agent?.id ? { parentAgentId: ctx.agent.id } : {}),
			...(sessionId ? { parentSessionKey: sessionId, rootSessionId: sessionId } : {}),
			signal: request.signal,
			onProgress: (progress: { status?: string; currentTool?: string; toolCount?: number }) => {
				request.onProgress?.({
					role: request.role,
					workerId: request.workerId,
					status:
						progress.status === "completed" ||
						progress.status === "failed" ||
						progress.status === "cancelled"
							? progress.status
							: "running",
					currentTool: progress.currentTool,
					toolCount: progress.toolCount,
				});
			},
		});

		if (result.aborted) {
			return {
				agent: result.id || request.workerId,
				status: "cancelled",
				...(result.output ? { output: result.output } : {}),
				...(result.abortReason || result.error ? { diagnostic: result.abortReason ?? result.error } : {}),
			};
		}

		if (result.exitCode === 0 && !result.error) {
			return {
				agent: result.id || request.workerId,
				status: "completed",
				output: result.output,
			};
		}

		return {
			agent: result.id || request.workerId,
			status: "failed",
			...(result.output ? { output: result.output } : {}),
			diagnostic: result.error || result.stderr || `Worker exited with code ${result.exitCode}`,
		};
	};
}
