/**
 * Shared types for omp-persistent-mode.
 *
 * Kept dependency-free so pure state, activity, team, and config modules can be
 * unit-tested directly under Node or Bun without loading the full OMP host.
 */

export interface PersistentConfig {
	defaultMaxRounds: number;
	defaultMaxMinutes: number;
	maxConsecutiveErrors: number;
	maxParallelAgents: number;
	teamModel?: string;
}

export type PersistentStatus = "idle" | "active" | "paused" | "done" | "stopped";

export type ActivityKind = "team" | "waiting";

export interface PersistentActivity {
	kind: ActivityKind;
	controller: AbortController;
	wake?: () => void;
}

export interface BatchSummaryEntry {
	role: string;
	agent?: string;
	status: string;
	cleanup_failed?: boolean;
	denied_tools?: string[];
}

export interface PersistentRunState {
	objective: string;
	status: PersistentStatus;
	rounds: number;
	maxRounds: number;
	maxMinutes: number;
	maxConsecutiveErrors: number;
	maxAgents: number;
	agentsUsed: number;
	maxParallelAgents: number;
	lastBatch?: BatchSummaryEntry[];
	startedAt: number;
	consecutiveErrors: number;
	reason?: string;
	inflight?: { round: number };
	activity?: PersistentActivity;
}

export interface PersistedStateSnapshot {
	version: 1;
	objective: string;
	status: PersistentStatus;
	rounds: number;
	maxRounds: number;
	maxMinutes: number;
	maxConsecutiveErrors: number;
	maxAgents: number;
	agentsUsed: number;
	maxParallelAgents: number;
	lastBatch?: BatchSummaryEntry[];
	startedAt: number;
	consecutiveErrors: number;
	reason?: string;
}

export interface TeamTask {
	role: string;
	task: string;
}

export interface WorkerReport {
	role: string;
	agent?: string;
	status: string;
	output?: string;
	diagnostic?: string;
	code?: string;
	cleanup_failed?: boolean;
	denied_tools?: string[];
}

export interface TeamBatchResult {
	needs_attention: boolean;
	agents_left: number;
	reports: WorkerReport[];
}

export interface WorkerExecutionRequest {
	workerId: string;
	index: number;
	objective: string;
	role: string;
	task: string;
	prompt: string;
	signal: AbortSignal;
	onProgress?: (update: WorkerProgressUpdate) => void;
}

export interface WorkerProgressUpdate {
	role: string;
	workerId: string;
	status: "running" | "completed" | "failed" | "cancelled";
	currentTool?: string;
	toolCount?: number;
}

export interface WorkerExecutionOutcome {
	agent?: string;
	status: string;
	output?: string;
	diagnostic?: string;
	code?: string;
	cleanupFailed?: boolean;
}

export type WorkerRunner = (request: WorkerExecutionRequest) => Promise<WorkerExecutionOutcome>;
