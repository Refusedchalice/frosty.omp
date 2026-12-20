import assert from "node:assert/strict";
import { test } from "bun:test";
import { DEFAULT_CONFIG } from "../../src/persistent-mode/config";
import { createIdleState } from "../../src/persistent-mode/state";
import { PERSISTENT_SPECIALIST_AGENT_NAME, runTeam, TEAM_GUARD_MESSAGE, teamGuard } from "../../src/persistent-mode/team";

function makeTeamState(overrides?: Partial<ReturnType<typeof createIdleState>>) {
	return {
		...createIdleState(DEFAULT_CONFIG),
		objective: "Fix parser bugs and verify tests",
		status: "active" as const,
		maxAgents: 3,
		agentsUsed: 0,
		maxParallelAgents: 2,
		startedAt: Date.now(),
		...overrides,
	};
}

test("teamGuard allows only read, grep, glob and records denied tools", () => {
	const workers = new Map<string, Set<string>>();
	const denied = new Set<string>();
	workers.set("worker-1", denied);

	assert.equal(teamGuard(workers, { agentId: "worker-1", toolName: "read" }), undefined);
	assert.equal(teamGuard(workers, { agentId: "worker-1", toolName: "grep" }), undefined);
	assert.equal(teamGuard(workers, { agentId: "worker-1", toolName: "glob" }), undefined);

	assert.equal(teamGuard(workers, { agentId: "worker-1", toolName: "bash" }), TEAM_GUARD_MESSAGE);
	assert.equal(teamGuard(workers, { agentId: "worker-1", toolName: "edit" }), TEAM_GUARD_MESSAGE);
	assert.deepEqual([...denied], ["bash", "edit"]);

	// Main agent and unrelated subagents are unaffected.
	assert.equal(teamGuard(workers, { agentId: "main", agentKind: "main", toolName: "bash" }), undefined);
	assert.equal(
		teamGuard(workers, { agentId: "other-sub", agentKind: "sub", agentName: "scout", toolName: "bash" }),
		undefined,
	);

	// Worker-thread subagent matched by persistent-specialist agent name is still blocked.
	assert.equal(
		teamGuard(workers, {
			agentId: "isolated-thread-worker",
			agentKind: "sub",
			agentName: PERSISTENT_SPECIALIST_AGENT_NAME,
			toolName: "write",
		}),
		TEAM_GUARD_MESSAGE,
	);
});

test("runTeam validates batch size, budget, and unique non-empty roles", async () => {
	const workers = new Map<string, Set<string>>();
	const runner = async () => ({ status: "completed", output: "ok" });
	const signal = new AbortController().signal;

	await assert.rejects(
		() => runTeam(runner, makeTeamState(), [], workers, signal),
		/Submit between 1 and 2 assignments per batch/,
	);
	await assert.rejects(
		() =>
			runTeam(
				runner,
				makeTeamState(),
				[
					{ role: "a", task: "1" },
					{ role: "b", task: "2" },
					{ role: "c", task: "3" },
				],
				workers,
				signal,
			),
		/Submit between 1 and 2 assignments per batch/,
	);
	await assert.rejects(
		() =>
			runTeam(
				runner,
				makeTeamState({ agentsUsed: 2 }),
				[
					{ role: "a", task: "1" },
					{ role: "b", task: "2" },
				],
				workers,
				signal,
			),
		/Insufficient agent budget/,
	);
	await assert.rejects(
		() =>
			runTeam(
				runner,
				makeTeamState(),
				[
					{ role: "dup", task: "1" },
					{ role: " dup ", task: "2" },
				],
				workers,
				signal,
			),
		/unique role/,
	);
});

test("runTeam runs workers in parallel, preserves order, tracks denied tools and failures", async () => {
	const state = makeTeamState({ maxAgents: 4, maxParallelAgents: 3 });
	const workers = new Map<string, Set<string>>();
	const signal = new AbortController().signal;

	const batch = await runTeam(
		async req => {
			if (req.role === "parser") {
				await new Promise(r => setTimeout(r, 25));
				return { agent: req.workerId, status: "completed", output: "Found off-by-one at parser.ts:42" };
			}
			if (req.role === "rogue") {
				// Simulate a worker attempting a forbidden tool.
				teamGuard(workers, { agentId: req.workerId, toolName: "bash" });
				return { agent: req.workerId, status: "completed", output: "Read findings only" };
			}
			const err = new Error("spawn failed") as Error & { code?: string };
			err.code = "SPAWN_ERR";
			throw err;
		},
		state,
		[
			{ role: "parser", task: "Inspect parser.ts" },
			{ role: "rogue", task: "Inspect fixtures" },
			{ role: "broken", task: "Inspect tests" },
		],
		workers,
		signal,
	);

	assert.equal(state.agentsUsed, 3);
	assert.equal(batch.agents_left, 1);
	assert.equal(batch.needs_attention, true);
	assert.deepEqual(
		batch.reports.map(r => r.role),
		["parser", "rogue", "broken"],
	);
	assert.equal(batch.reports[0].status, "completed");
	assert.match(batch.reports[0].output ?? "", /parser\.ts:42/);
	assert.equal(batch.reports[1].status, "completed");
	assert.deepEqual(batch.reports[1].denied_tools, ["bash"]);
	assert.equal(batch.reports[2].status, "start-failed");
	assert.equal(batch.reports[2].code, "SPAWN_ERR");
	assert.equal(workers.size, 0);
	assert.equal(state.lastBatch?.length, 3);
});

test("runTeam marks empty completed output as empty and flags needs_attention", async () => {
	const state = makeTeamState({ maxAgents: 2, maxParallelAgents: 2 });
	const workers = new Map<string, Set<string>>();
	const batch = await runTeam(
		async req => ({ agent: req.workerId, status: "completed", output: "   " }),
		state,
		[{ role: "reviewer", task: "Review diff" }],
		workers,
		new AbortController().signal,
	);

	assert.equal(batch.needs_attention, true);
	assert.equal(batch.reports[0].status, "empty");
	assert.equal(batch.reports[0].output, undefined);
});
