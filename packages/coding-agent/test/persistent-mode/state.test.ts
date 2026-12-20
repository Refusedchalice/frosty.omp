import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "bun:test";
import { DEFAULT_CONFIG, loadPersistentConfig } from "../../src/persistent-mode/config";
import {
	createIdleState,
	formatStatusLine,
	nextRoundDecision,
	renderRoundPrompt,
	renderStatus,
	restorePersistedState,
	serializeState,
} from "../../src/persistent-mode/state";

test("createIdleState uses config defaults and renders idle status", () => {
	const state = createIdleState(DEFAULT_CONFIG);
	assert.equal(state.status, "idle");
	assert.equal(state.maxRounds, 50);
	assert.equal(state.maxMinutes, 120);
	assert.equal(state.maxConsecutiveErrors, 3);
	assert.equal(state.maxParallelAgents, 4);
	assert.deepEqual(JSON.parse(renderStatus(state)), { status: "idle" });
	assert.equal(formatStatusLine(state), undefined);
});

test("nextRoundDecision enforces status, inflight, round, time, and error budgets", () => {
	const startedAt = 1_000_000;
	const state = {
		...createIdleState(DEFAULT_CONFIG),
		objective: "Ship the fix",
		status: "active" as const,
		rounds: 2,
		maxRounds: 3,
		maxMinutes: 10,
		maxConsecutiveErrors: 3,
		startedAt,
	};

	assert.equal(nextRoundDecision(state, 3, startedAt + 60_000), undefined);
	assert.equal(nextRoundDecision(state, 4, startedAt + 60_000), "round-limit");
	assert.equal(nextRoundDecision(state, 3, startedAt + 10 * 60_000), "time-limit");
	assert.equal(nextRoundDecision({ ...state, consecutiveErrors: 3 }, 3, startedAt + 60_000), "error");
	assert.equal(nextRoundDecision({ ...state, inflight: { round: 2 } }, 3, startedAt + 60_000), "inflight");
	assert.equal(nextRoundDecision({ ...state, status: "paused" }, 3, startedAt + 60_000), "inactive");
});

test("renderRoundPrompt includes solo vs team guidance and remaining budget", () => {
	const startedAt = 1_000_000;
	const solo = {
		...createIdleState(DEFAULT_CONFIG),
		objective: "Fix tests",
		status: "active" as const,
		rounds: 1,
		maxRounds: 5,
		maxMinutes: 30,
		startedAt,
	};
	const soloPrompt = renderRoundPrompt(solo, 2, startedAt + 5 * 60_000);
	assert.match(soloPrompt, /<persistent_round>/);
	assert.match(soloPrompt, /Round: 2\/5/);
	assert.match(soloPrompt, /Elapsed: 5m of a 30m budget \(25m left\)/);
	assert.doesNotMatch(soloPrompt, /persistent_team/);

	const team = {
		...solo,
		maxAgents: 3,
		agentsUsed: 1,
		maxParallelAgents: 2,
		lastBatch: [{ role: "parser", status: "completed" }],
	};
	const teamPrompt = renderRoundPrompt(team, 2, startedAt + 5 * 60_000);
	assert.match(teamPrompt, /Remaining worker attempts: 2, parallel limit: 2/);
	assert.match(teamPrompt, /"role":"parser"/);
});

test("renderStatus and formatStatusLine include team and activity fields", () => {
	const startedAt = 1_000_000;
	const state = {
		...createIdleState(DEFAULT_CONFIG),
		objective: "Audit parser",
		status: "active" as const,
		rounds: 2,
		maxRounds: 10,
		maxMinutes: 60,
		maxAgents: 4,
		agentsUsed: 1,
		maxParallelAgents: 2,
		startedAt,
		activity: { kind: "waiting" as const, controller: new AbortController() },
	};
	const status = JSON.parse(renderStatus(state, startedAt + 12 * 60_000));
	assert.equal(status.status, "active");
	assert.equal(status.round, 2);
	assert.equal(status.rounds_left, 8);
	assert.equal(status.elapsed_minutes, 12);
	assert.equal(status.minutes_left, 48);
	assert.equal(status.activity, "waiting");
	assert.equal(status.agents_left, 3);

	const line = formatStatusLine(state, startedAt + 12 * 60_000);
	assert.equal(line, "persistent (waiting): r2/10 · 48m left · agents 3/4");
});

test("restorePersistedState converts active prior-process runs to paused (restarted)", () => {
	const active = {
		...createIdleState(DEFAULT_CONFIG),
		objective: "Refactor router",
		status: "active" as const,
		rounds: 4,
		maxRounds: 20,
		maxMinutes: 90,
		maxAgents: 3,
		agentsUsed: 2,
		startedAt: 123_456,
	};
	const snapshot = serializeState(active);
	const restored = restorePersistedState(snapshot, DEFAULT_CONFIG);
	assert.equal(restored.status, "paused");
	assert.equal(restored.reason, "restarted");
	assert.equal(restored.objective, "Refactor router");
	assert.equal(restored.rounds, 4);
	assert.equal(restored.agentsUsed, 2);

	const doneSnapshot = serializeState({ ...active, status: "done", reason: "finished: all green" });
	const restoredDone = restorePersistedState(doneSnapshot, DEFAULT_CONFIG);
	assert.equal(restoredDone.status, "done");
	assert.equal(restoredDone.reason, "finished: all green");
});

test("loadPersistentConfig merges lockfile, project overrides, and env vars", () => {
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "omp-pm-cfg-"));
	try {
		const home = path.join(tmp, "home");
		const cwd = path.join(tmp, "project");
		fs.mkdirSync(path.join(home, ".omp", "plugins"), { recursive: true });
		fs.mkdirSync(path.join(cwd, ".omp"), { recursive: true });

		fs.writeFileSync(
			path.join(home, ".omp", "plugins", "omp-plugins.lock.json"),
			JSON.stringify({
				plugins: {},
				settings: {
					"omp-persistent-mode": {
						defaultMaxRounds: 25,
						defaultMaxMinutes: 45,
						maxConsecutiveErrors: 5,
						maxParallelAgents: 6,
					},
				},
			}),
		);

		fs.writeFileSync(
			path.join(cwd, ".omp", "plugin-overrides.json"),
			JSON.stringify({
				settings: {
					"omp-persistent-mode": {
						defaultMaxRounds: 15,
					},
				},
			}),
		);

		const cfg = loadPersistentConfig({
			cwd,
			home,
			env: { OMP_PERSISTENT_MAX_PARALLEL_AGENTS: "2" },
		});
		assert.deepEqual(cfg, {
			defaultMaxRounds: 15,
			defaultMaxMinutes: 45,
			maxConsecutiveErrors: 5,
			maxParallelAgents: 2,
		});
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
});
