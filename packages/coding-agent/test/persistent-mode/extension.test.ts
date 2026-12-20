import assert from "node:assert/strict";
import { test } from "bun:test";
import { createPersistentModeExtension, parseStartCommandArgs, PERSISTENT_STATE_ENTRY_TYPE } from "../../src/persistent-mode";
import type { PersistentConfig, WorkerRunner } from "../../src/persistent-mode/types";

/** Minimal in-memory mock of OMP's ExtensionAPI and ExtensionContext for end-to-end tests. */
function createMockOmpHarness(options?: {
	config?: PersistentConfig;
	workerRunner?: WorkerRunner;
	waitPollIntervalMs?: number;
}) {
	const handlers = new Map<string, Array<(...args: any[]) => any>>();
	const tools = new Map<string, any>();
	const commands = new Map<string, any>();
	const branch: any[] = [];
	const sentUserMessages: string[] = [];
	const notifications: Array<{ message: string; level?: string }> = [];
	const statusHistory: Array<string | undefined> = [];
	let activeTools = [
		"read",
		"edit",
		"write",
		"bash",
		"persistent_start",
		"persistent_team",
		"persistent_wait",
		"persistent_pause",
		"persistent_resume",
		"persistent_status",
		"persistent_finish",
		"persistent_stop",
	];
	let pendingMessages = false;

	const schemaNode = () => ({
		describe: () => schemaNode(),
		optional: () => schemaNode(),
	});

	const pi = {
		zod: {
			object: () => schemaNode(),
			string: () => schemaNode(),
			number: () => schemaNode(),
			array: () => schemaNode(),
		},
		setLabel: () => {},
		on(event: string, handler: (...args: any[]) => any) {
			const list = handlers.get(event) ?? [];
			list.push(handler);
			handlers.set(event, list);
		},
		registerTool(def: any) {
			tools.set(def.name, def);
		},
		registerCommand(name: string, def: any) {
			commands.set(name, def);
		},
		appendEntry(customType: string, data?: unknown) {
			branch.push({ type: "custom", customType, data });
		},
		async sendUserMessage(content: string) {
			sentUserMessages.push(content);
		},
		getActiveTools() {
			return [...activeTools];
		},
		async setActiveTools(next: string[]) {
			activeTools = [...next];
		},
	};

	const mainCtx = {
		cwd: "/tmp/project",
		hasUI: true,
		agent: { kind: "main" as const, id: "main", name: "main", depth: 0 },
		hasPendingMessages: () => pendingMessages,
		ui: {
			notify: (message: string, level?: string) => notifications.push({ message, level }),
			setStatus: (_key: string, text: string | undefined) => statusHistory.push(text),
		},
		sessionManager: {
			getSessionId: () => "sess-1",
			getBranch: () => branch,
		},
	};

	const ext = createPersistentModeExtension({
		config: options?.config ?? {
			defaultMaxRounds: 5,
			defaultMaxMinutes: 30,
			maxConsecutiveErrors: 3,
			maxParallelAgents: 2,
		},
		createWorkerRunner: options?.workerRunner ? () => options.workerRunner! : undefined,
		waitPollIntervalMs: options?.waitPollIntervalMs ?? 20,
	});
	ext(pi as any);

	async function emit(event: string, payload: any, ctx: any = mainCtx) {
		let lastResult: any;
		for (const fn of handlers.get(event) ?? []) {
			lastResult = await fn(payload, ctx);
		}
		return lastResult;
	}

	async function callTool(name: string, params: Record<string, unknown> = {}, opts?: { signal?: AbortSignal; ctx?: any }) {
		const tool = tools.get(name);
		assert.ok(tool, `tool ${name} should be registered`);
		const result = await tool.execute("call-1", params, opts?.signal, undefined, opts?.ctx ?? mainCtx);
		return JSON.parse(result.content[0].text);
	}

	async function simulateHumanPrompt(text: string) {
		branch.push({ type: "message", message: { role: "user", content: text } });
		await emit("input", { type: "input", text, source: "interactive" });
		await emit("before_agent_start", { type: "before_agent_start", reason: "prompt", prompt: text, systemPrompt: [] });
	}

	async function simulateSessionStop(stopReason = "stop") {
		const res = await emit("session_stop", {
			type: "session_stop",
			last_assistant_message: { role: "assistant", stopReason, timestamp: Date.now() },
			signal: new AbortController().signal,
		});
		if (res?.decision === "block") {
			branch.push({
				type: "custom_message",
				customType: "session-stop-continuation",
				attribution: "agent",
				content: res.reason,
			});
		}
		return res;
	}

	return {
		pi,
		mainCtx,
		branch,
		tools,
		commands,
		sentUserMessages,
		notifications,
		statusHistory,
		getActiveTools: () => activeTools,
		setPendingMessages: (v: boolean) => {
			pendingMessages = v;
		},
		emit,
		callTool,
		simulateHumanPrompt,
		simulateSessionStop,
	};
}

test("full multi-round loop continues via session_stop until persistent_finish", async () => {
	const h = createMockOmpHarness();
	await h.emit("session_start", { type: "session_start" });
	await h.simulateHumanPrompt("Fix all failing tests in persistent mode");

	const started = await h.callTool("persistent_start", {
		objective: "All tests pass",
		max_rounds: 3,
	});
	assert.equal(started.status, "active");
	assert.equal(started.round, 0);
	assert.equal(started.max_rounds, 3);

	// End of initial human turn -> schedules Round 1
	const r1 = await h.simulateSessionStop("stop");
	assert.equal(r1?.decision, "block");
	assert.match(r1?.reason, /Round: 1\/3/);

	// During automated round 1, calling persistent_start again fails (already active)
	await assert.rejects(() => h.callTool("persistent_start", { objective: "Another" }), /already active/);

	// End of Round 1 -> schedules Round 2
	const r2 = await h.simulateSessionStop("stop");
	assert.equal(r2?.decision, "block");
	assert.match(r2?.reason, /Round: 2\/3/);

	// Model finishes during Round 2
	const finished = await h.callTool("persistent_finish", { summary: "Fixed 2 bugs; npm test green" });
	assert.equal(finished.status, "done");
	assert.match(finished.reason, /Fixed 2 bugs/);

	// session_stop now settles cleanly without blocking
	const afterFinish = await h.simulateSessionStop("stop");
	assert.equal(afterFinish, undefined);
});

test("human-turn guard blocks persistent_start and persistent_resume on automated continuation turns and subagents", async () => {
	const h = createMockOmpHarness();
	await h.emit("session_start", { type: "session_start" });

	// Subagent cannot start persistent mode and has persistent_* hidden on session_start
	const subCtx = {
		...h.mainCtx,
		agent: { kind: "sub" as const, id: "sub-1", name: "scout", depth: 1, parentId: "main" },
	};
	await h.emit("session_start", { type: "session_start" }, subCtx);
	assert.equal(h.getActiveTools().includes("persistent_start"), false);
	await assert.rejects(
		() => h.callTool("persistent_start", { objective: "Sub run" }, { ctx: subCtx }),
		/Only the lead/,
	);

	// Start on a human turn, advance into continuation round 1, pause, then try to resume without human input
	await h.simulateHumanPrompt("Start persistent mode");
	await h.callTool("persistent_start", { objective: "Work", max_rounds: 5 });
	await h.simulateSessionStop("stop"); // now inside automated round 1

	await h.callTool("persistent_pause", { reason: "need user review" });
	await assert.rejects(() => h.callTool("persistent_resume"), /direct human message/);

	// Once user sends a new message, persistent_resume succeeds
	await h.simulateHumanPrompt("Please resume");
	const resumed = await h.callTool("persistent_resume");
	assert.equal(resumed.status, "active");
});

test("pauses on round-limit, consecutive errors, max-tokens, and abort", async () => {
	const h = createMockOmpHarness();
	await h.emit("session_start", { type: "session_start" });
	await h.simulateHumanPrompt("Run");
	await h.callTool("persistent_start", { objective: "Test caps", max_rounds: 1 });

	assert.equal((await h.simulateSessionStop("stop"))?.decision, "block"); // round 1
	assert.equal(await h.simulateSessionStop("stop"), undefined); // round 2 > max_rounds 1
	assert.equal((await h.callTool("persistent_status")).reason, "round-limit");

	// Consecutive errors pause at threshold (3)
	await h.simulateHumanPrompt("New run for errors");
	await h.callTool("persistent_start", { objective: "Error test", max_rounds: 10 });
	assert.equal((await h.simulateSessionStop("error"))?.decision, "block"); // error 1 -> continue
	assert.equal((await h.simulateSessionStop("error"))?.decision, "block"); // error 2 -> continue
	assert.equal(await h.simulateSessionStop("error"), undefined); // error 3 -> pause
	assert.equal((await h.callTool("persistent_status")).reason, "error");

	// Max-tokens (length) pauses immediately
	await h.simulateHumanPrompt("Resume for max tokens");
	await h.callTool("persistent_resume");
	assert.equal(await h.simulateSessionStop("length"), undefined);
	assert.equal((await h.callTool("persistent_status")).reason, "max-tokens");

	// User abort caught even via agent_end when session_stop is skipped
	await h.simulateHumanPrompt("Resume for abort");
	await h.callTool("persistent_resume");
	await h.emit("agent_end", {
		type: "agent_end",
		messages: [{ role: "assistant", stopReason: "aborted", timestamp: 999 }],
	});
	const st = await h.callTool("persistent_status");
	assert.equal(st.status, "paused");
	assert.equal(st.reason, "cancelled");
});

test("persistent_wait wakes on input event and persistent_team enforces read-only tool guard", async () => {
	let capturedWorkerId = "";
	const h = createMockOmpHarness({
		workerRunner: async req => {
			capturedWorkerId = req.workerId;
			// Simulate the child attempting a blocked tool through the extension's tool_call hook
			const blockRes = await h.emit(
				"tool_call",
				{ type: "tool_call", toolName: "bash", input: { command: "rm -rf /" } },
				{
					...h.mainCtx,
					agent: { kind: "sub", id: req.workerId, name: "persistent-specialist", depth: 1, parentId: "main" },
				},
			);
			assert.equal(blockRes?.block, true);
			return { agent: req.workerId, status: "completed", output: "Checked files read-only" };
		},
	});
	await h.emit("session_start", { type: "session_start" });
	await h.simulateHumanPrompt("Run with team and wait");
	await h.callTool("persistent_start", { objective: "Team check", max_rounds: 5, max_agents: 2 });

	// persistent_team runs specialist and reports denied_tools
	const batch = await h.callTool("persistent_team", {
		tasks: [{ role: "reviewer", task: "Check src/ for issues" }],
	});
	assert.ok(capturedWorkerId);
	assert.equal(batch.agents_left, 1);
	assert.equal(batch.needs_attention, true);
	assert.deepEqual(batch.reports[0].denied_tools, ["bash"]);

	// persistent_wait wakes immediately when input arrives
	const waitPromise = h.callTool("persistent_wait", { seconds: 30, reason: "wait for CI" });
	setTimeout(() => {
		void h.emit("input", { type: "input", text: "status update", source: "interactive" });
	}, 25);
	const waitRes = await waitPromise;
	assert.deepEqual(waitRes, { woke: "inbox", check: "wait for CI" });
});

test("/persistent slash command and branch restore work end-to-end", async () => {
	assert.deepEqual(parseStartCommandArgs("--rounds 10 --minutes=45 -a 3 Fix all tests"), {
		objective: "Fix all tests",
		maxRounds: 10,
		maxMinutes: 45,
		maxAgents: 3,
	});

	const h = createMockOmpHarness({
		workerRunner: async req => ({ agent: req.workerId, status: "completed", output: "ok" }),
	});
	await h.emit("session_start", { type: "session_start" });

	const cmd = h.commands.get("persistent");
	await cmd.handler("start --rounds 4 --agents 2 Ship feature", h.mainCtx);
	assert.equal(h.sentUserMessages.length, 1);
	assert.match(h.sentUserMessages[0], /Ship feature/);

	// Branch now contains a persisted active entry; simulating a process restart restores it as paused (restarted)
	assert.ok(h.branch.some(e => e.type === "custom" && e.customType === PERSISTENT_STATE_ENTRY_TYPE));
	await h.emit("session_start", { type: "session_start" });
	const restored = await h.callTool("persistent_status");
	assert.equal(restored.status, "paused");
	assert.equal(restored.reason, "restarted");
	assert.equal(restored.objective, "Ship feature");

	// /persistent resume resumes and sends continuation prompt
	await cmd.handler("resume", h.mainCtx);
	assert.equal((await h.callTool("persistent_status")).status, "active");
	assert.equal(h.sentUserMessages.length, 2);

	// /persistent stop stops cleanly
	await cmd.handler("stop done for now", h.mainCtx);
	const stopped = await h.callTool("persistent_status");
	assert.equal(stopped.status, "stopped");
	assert.equal(stopped.reason, "done for now");
});
