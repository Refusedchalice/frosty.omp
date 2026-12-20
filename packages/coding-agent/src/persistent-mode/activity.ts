import { setTimeout as sleep } from "node:timers/promises";
import type { ActivityKind, PersistentActivity, PersistentRunState } from "./types";

const MAX_TIMER_MS = 2 ** 31 - 1;
const DEFAULT_POLL_INTERVAL_MS = 250;

/**
 * Enforce the run's wall-clock budget during long-running tools (`persistent_team`,
 * `persistent_wait`). The wall clock does not reset on pause/resume.
 */
export async function withActivity<T>(
	state: PersistentRunState,
	kind: ActivityKind,
	signal: AbortSignal | undefined,
	work: (signal: AbortSignal, activity: PersistentActivity) => Promise<T>,
): Promise<T> {
	if (state.status !== "active" || state.activity) {
		throw new Error("Requires an active, available run");
	}
	const deadline = state.startedAt + state.maxMinutes * 60_000;
	const controller = new AbortController();
	const activity: PersistentActivity = { kind, controller };
	state.activity = activity;
	const combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
	let timer: ReturnType<typeof setTimeout> | undefined;

	function arm(): void {
		const left = deadline - Date.now();
		if (left > 0) {
			timer = setTimeout(arm, Math.min(MAX_TIMER_MS, left));
			timer.unref?.();
		} else {
			state.status = "paused";
			state.reason = "time-limit";
			controller.abort();
		}
	}

	try {
		arm();
		combined.throwIfAborted();
		return await work(combined, activity);
	} finally {
		if (timer !== undefined) clearTimeout(timer);
		state.activity = undefined;
		if (signal?.aborted && state.status === "active") {
			state.status = "paused";
			state.reason = "cancelled";
		}
	}
}

export interface RestOptions {
	pollIntervalMs?: number;
}

export interface RestResult {
	woke: "inbox" | "timer";
	check: string;
}

/**
 * Sleep inside `persistent_wait` so the agent pauses cleanly before rechecking
 * external work without burning model turns. Wakes early if new input arrives
 * (either via `activity.wake()` from an `input` hook or via `hasPendingMessages()`).
 */
export async function rest(
	hasPendingMessages: () => boolean,
	seconds: number,
	reason: string,
	signal: AbortSignal,
	activity: PersistentActivity,
	options?: RestOptions,
): Promise<RestResult> {
	if (!Number.isSafeInteger(seconds) || seconds <= 0 || seconds > Number.MAX_SAFE_INTEGER / 1000) {
		throw new Error("seconds must be a positive whole number of seconds");
	}
	if (!reason.trim()) {
		throw new Error("Describe what to check after waking");
	}

	const wake = new AbortController();
	activity.wake = () => wake.abort();
	const until = Date.now() + seconds * 1000;
	const interrupt = AbortSignal.any([signal, wake.signal]);

	if (hasPendingMessages()) {
		activity.wake();
	}

	const pollMs = Math.max(10, options?.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS);
	let pollTimer: ReturnType<typeof setInterval> | undefined;
	if (!interrupt.aborted) {
		pollTimer = setInterval(() => {
			try {
				if (hasPendingMessages()) wake.abort();
			} catch {
				// Ignore transient host errors while polling pending messages.
			}
		}, pollMs);
		pollTimer.unref?.();
	}

	try {
		for (let left = seconds * 1000; left > 0; left = until - Date.now()) {
			await sleep(Math.min(left, MAX_TIMER_MS), undefined, { signal: interrupt });
		}
	} catch (error) {
		if (signal.aborted || !wake.signal.aborted) throw error;
	} finally {
		if (pollTimer !== undefined) clearInterval(pollTimer);
	}

	return {
		woke: wake.signal.aborted ? "inbox" : "timer",
		check: reason,
	};
}
