import assert from "node:assert/strict";
import { test } from "bun:test";
import { rest, withActivity } from "../../src/persistent-mode/activity";
import { DEFAULT_CONFIG } from "../../src/persistent-mode/config";
import { createIdleState } from "../../src/persistent-mode/state";

test("withActivity pauses run with time-limit when wall-clock deadline expires", async () => {
	const state = {
		...createIdleState(DEFAULT_CONFIG),
		objective: "Wait for build",
		status: "active" as const,
		maxMinutes: 0.001, // 60ms
		startedAt: Date.now(),
	};

	await assert.rejects(
		() =>
			withActivity(state, "waiting", undefined, async (signal, activity) => {
				return rest(() => false, 10, "check CI build", signal, activity, { pollIntervalMs: 20 });
			}),
	);

	assert.equal(state.status, "paused");
	assert.equal(state.reason, "time-limit");
	assert.equal(state.activity, undefined);
});

test("withActivity pauses run with cancelled when caller signal aborts", async () => {
	const state = {
		...createIdleState(DEFAULT_CONFIG),
		objective: "Wait for deploy",
		status: "active" as const,
		maxMinutes: 10,
		startedAt: Date.now(),
	};
	const caller = new AbortController();
	setTimeout(() => caller.abort(), 30);

	await assert.rejects(
		() =>
			withActivity(state, "waiting", caller.signal, async (signal, activity) => {
				return rest(() => false, 10, "check deploy", signal, activity, { pollIntervalMs: 20 });
			}),
	);

	assert.equal(state.status, "paused");
	assert.equal(state.reason, "cancelled");
	assert.equal(state.activity, undefined);
});

test("rest wakes immediately when pending messages exist or activity.wake() fires", async () => {
	const state = {
		...createIdleState(DEFAULT_CONFIG),
		objective: "Wait",
		status: "active" as const,
		maxMinutes: 10,
		startedAt: Date.now(),
	};

	// Immediate pending message
	const immediate = await withActivity(state, "waiting", undefined, (signal, activity) =>
		rest(() => true, 60, "check job", signal, activity, { pollIntervalMs: 20 }),
	);
	assert.deepEqual(immediate, { woke: "inbox", check: "check job" });

	// Wake via activity.wake() (simulating input hook)
	const byWake = await withActivity(state, "waiting", undefined, (signal, activity) => {
		setTimeout(() => activity.wake?.(), 25);
		return rest(() => false, 60, "check job again", signal, activity, { pollIntervalMs: 500 });
	});
	assert.deepEqual(byWake, { woke: "inbox", check: "check job again" });
});

test("rest validates seconds and reason and wakes on timer", async () => {
	const state = {
		...createIdleState(DEFAULT_CONFIG),
		objective: "Wait",
		status: "active" as const,
		maxMinutes: 10,
		startedAt: Date.now(),
	};

	await assert.rejects(
		() =>
			withActivity(state, "waiting", undefined, (signal, activity) =>
				rest(() => false, 0, "check", signal, activity),
			),
		/positive whole number/,
	);

	await assert.rejects(
		() =>
			withActivity(state, "waiting", undefined, (signal, activity) =>
				rest(() => false, 1, "   ", signal, activity),
			),
		/Describe what to check/,
	);

	const res = await withActivity(state, "waiting", undefined, (signal, activity) =>
		rest(() => false, 1, "recheck build status", signal, activity, { pollIntervalMs: 50 }),
	);
	assert.deepEqual(res, { woke: "timer", check: "recheck build status" });
});
