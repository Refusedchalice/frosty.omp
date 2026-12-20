import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { lookup } from "@oh-my-pi/pi-coding-agent/config/registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createFrostyExtensionWithOptions, FROSTY_BUDGET_ENTRY_TYPE, FROSTY_LEAN_ENTRY_TYPE } from "../../src/frosty";
import {
	evaluateBudget,
	formatBudgetStatusLine,
	parseBudgetSetArgs,
	parseCostAmount,
	parseTokenAmount,
	restoreBudgetSnapshot,
	serializeBudget,
} from "../../src/frosty/budget";
import { computeLeanToolList, CORE_LEAN_TOOLS, formatLeanStatusLine, parseLeanArgs } from "../../src/frosty/lean";
import { formatTokens, formatUsd, summarizeBranchUsage } from "../../src/frosty/usage";
import { createPersistentModeExtension } from "../../src/persistent-mode";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "../helpers/settings-test-state";

describe("frosty usage helpers", () => {
	it("aggregates tokens, USD spend, cache hit rate, and averages from branch messages", () => {
		const summary = summarizeBranchUsage([
			{ type: "message", message: { role: "user" } },
			{
				type: "message",
				message: {
					role: "assistant",
					usage: { input: 1_000, output: 500, cacheRead: 3_000, cacheWrite: 1_000, cost: { total: 0.015 } },
				},
			},
			{
				type: "message",
				message: {
					role: "assistant",
					usage: { input: 500, output: 500, cacheRead: 4_500, cacheWrite: 0, cost: { total: 0.01 } },
				},
			},
		]);

		expect(summary.turns).toBe(2);
		expect(summary.input).toBe(1_500);
		expect(summary.output).toBe(1_000);
		expect(summary.cacheRead).toBe(7_500);
		expect(summary.cacheWrite).toBe(1_000);
		expect(summary.totalTokens).toBe(11_000);
		expect(summary.costUsd).toBeCloseTo(0.025, 6);
		expect(summary.cacheHitRatePct).toBe(75);
		expect(summary.avgTokensPerTurn).toBe(5_500);
		expect(formatTokens(summary.totalTokens)).toBe("11k");
		expect(formatTokens(1_500_000)).toBe("1.5M");
		expect(formatUsd(0.0042)).toBe("$0.0042");
		expect(formatUsd(1.25)).toBe("$1.25");
	});
});

describe("frosty budget helpers", () => {
	it("parses cost and token shorthands cleanly", () => {
		expect(parseCostAmount("$2.50")).toBe(2.5);
		expect(parseCostAmount("0")).toBeUndefined();
		expect(parseTokenAmount("250k")).toBe(250_000);
		expect(parseTokenAmount("1.5M")).toBe(1_500_000);
		expect(parseTokenAmount("12,500")).toBe(12_500);
		expect(parseTokenAmount("-5")).toBeUndefined();
	});

	it("parses /budget set flags and rejects inverted thresholds", () => {
		const ok = parseBudgetSetArgs("--warn-cost $2 --max-cost 5 --warn-tokens 100k --max-tokens=250k");
		expect(ok.error).toBeUndefined();
		expect(ok.config).toEqual({
			warnCostUsd: 2,
			maxCostUsd: 5,
			warnTokens: 100_000,
			maxTokens: 250_000,
		});

		const bad = parseBudgetSetArgs("--warn-cost 10 --max-cost 5");
		expect(bad.error).toContain("--warn-cost");
	});

	it("evaluates warnings, hard caps, status line, and serialization roundtrip", () => {
		const cfg = { warnCostUsd: 1, maxCostUsd: 5, warnTokens: 50_000, maxTokens: 100_000 };
		const snap = serializeBudget(cfg);
		expect(restoreBudgetSnapshot(snap, {})).toEqual(cfg);

		const under = summarizeBranchUsage([
			{ type: "message", message: { role: "assistant", usage: { input: 20_000, output: 5_000, cost: { total: 0.4 } } } },
		]);
		expect(evaluateBudget(cfg, under)).toEqual({});
		expect(formatBudgetStatusLine(cfg, under, false)).toBe("budget: $0.40/$5.00 · 25k/100k tok");

		const warned = summarizeBranchUsage([
			{ type: "message", message: { role: "assistant", usage: { input: 55_000, output: 5_000, cost: { total: 1.5 } } } },
		]);
		expect(evaluateBudget(cfg, warned).warningReason).toContain("cost");
		expect(evaluateBudget(cfg, warned).warningReason).toContain("tokens");

		const hit = summarizeBranchUsage([
			{ type: "message", message: { role: "assistant", usage: { input: 95_000, output: 10_000, cost: { total: 2.0 } } } },
		]);
		expect(evaluateBudget(cfg, hit).exceededReason).toContain("token cap reached");
		expect(formatBudgetStatusLine(cfg, hit, true)).toBe("BUDGET HIT: $2.00/$5.00 · 105k/100k tok");
	});
});

describe("frosty lean mode helpers", () => {
	it("parses /lean arguments and computes deterministic trimmed tool lists", () => {
		expect(parseLeanArgs("")).toEqual({ action: "status", include: [], exclude: [] });
		expect(parseLeanArgs("on +lsp -bash")).toEqual({ action: "on", include: ["lsp"], exclude: ["bash"] });
		expect(parseLeanArgs("off")).toEqual({ action: "off", include: [], exclude: [] });

		const all = [
			"read",
			"write",
			"edit",
			"bash",
			"grep",
			"glob",
			"lsp",
			"browser",
			"web_search",
			"persistent_start",
			"persistent_finish",
		];

		expect(computeLeanToolList(all)).toEqual([...CORE_LEAN_TOOLS]);
		expect(computeLeanToolList(all, { include: ["lsp"], exclude: ["bash"] })).toEqual([
			"read",
			"write",
			"edit",
			"grep",
			"glob",
			"lsp",
		]);
		expect(computeLeanToolList(all, { keepPersistent: true })).toEqual([
			...CORE_LEAN_TOOLS,
			"persistent_start",
			"persistent_finish",
		]);
		expect(formatLeanStatusLine(true, 6, 24)).toBe("lean: 6/24 tools");
		expect(formatLeanStatusLine(false, 24, 24)).toBeUndefined();
	});
});

describe("frosty built-in extension integration", () => {
	let settingsState: SettingsTestState | undefined;
	let tempDir: TempDir;

	beforeEach(() => {
		settingsState = beginSettingsTest();
		tempDir = TempDir.createSync("frosty-ext-");
	});

	afterEach(() => {
		restoreSettingsTestState(settingsState);
		AgentStorage.close();
		tempDir.removeSync();
	});

	function createMockHost(settings: Settings, initialTools: string[]) {
		const handlers = new Map<string, Array<(...args: any[]) => any>>();
		const commands = new Map<string, any>();
		const tools = new Map<string, any>();
		const branch: any[] = [];
		const notifications: Array<{ message: string; level?: string }> = [];
		const statuses = new Map<string, string | undefined>();
		let activeTools = [...initialTools];
		const allToolDefs = initialTools.map(name => ({ name }));

		const schemaNode = () => ({ describe: () => schemaNode(), optional: () => schemaNode() });
		const pi = {
			zod: {
				object: () => schemaNode(),
				string: () => schemaNode(),
				number: () => schemaNode(),
				array: () => schemaNode(),
			},
			pi: { settings },
			setLabel: () => {},
			on(event: string, handler: (...args: any[]) => any) {
				const list = handlers.get(event) ?? [];
				list.push(handler);
				handlers.set(event, list);
			},
			registerTool(def: any) {
				tools.set(def.name, def);
				if (!allToolDefs.some(t => t.name === def.name)) {
					allToolDefs.push({ name: def.name });
					activeTools.push(def.name);
				}
			},
			registerCommand(name: string, def: any) {
				commands.set(name, def);
			},
			appendEntry(customType: string, data?: unknown) {
				branch.push({ type: "custom", customType, data });
			},
			async sendUserMessage() {},
			getActiveTools: () => [...activeTools],
			getAllTools: () => [...allToolDefs],
			async setActiveTools(next: string[]) {
				activeTools = [...next];
			},
		};

		const ctx = {
			cwd: tempDir.path(),
			hasUI: true,
			agent: { kind: "main" as const, id: "main", name: "main", depth: 0 },
			hasPendingMessages: () => false,
			ui: {
				notify: (message: string, level?: string) => notifications.push({ message, level }),
				setStatus: (key: string, text: string | undefined) => statuses.set(key, text),
			},
			sessionManager: {
				getSessionId: () => "frosty-sess-1",
				getBranch: () => branch,
			},
		};

		async function emit(event: string, payload: any) {
			let last: any;
			for (const fn of handlers.get(event) ?? []) {
				const res = await fn(payload, ctx);
				if (res !== undefined) last = res;
			}
			return last;
		}

		return { pi, ctx, commands, tools, branch, notifications, statuses, emit };
	}

	it("disables unconfigured recap.enabled by default", async () => {
		const cwd = tempDir.path();
		const agentDir = path.join(cwd, "agent-default");
		const settings = await Settings.init({ cwd, agentDir });
		const host = createMockHost(settings, [...CORE_LEAN_TOOLS, "lsp", "browser"]);
		createFrostyExtensionWithOptions({ env: {} })(host.pi as any);

		const recap = lookup("recap.enabled")!;
		expect(recap.get(settings)).toBe(false);
		expect(recap.provenance(settings)).toBe("runtime");

		await host.emit("session_shutdown", { type: "session_shutdown" });
	});

	it("respects explicit user recap.enabled: true config", async () => {
		const cwd = tempDir.path();
		const agentDirExplicit = path.join(cwd, "agent-explicit");
		await Bun.write(path.join(agentDirExplicit, "config.yml"), "recap:\n  enabled: true\n");
		const settingsExplicit = await Settings.init({ cwd, agentDir: agentDirExplicit });
		const hostExplicit = createMockHost(settingsExplicit, [...CORE_LEAN_TOOLS]);
		createFrostyExtensionWithOptions({ env: {} })(hostExplicit.pi as any);

		const recap = lookup("recap.enabled")!;
		expect(recap.get(settingsExplicit)).toBe(true);
		expect(recap.provenance(settingsExplicit)).toBe("global");

		await hostExplicit.emit("session_shutdown", { type: "session_shutdown" });
	});

	it("toggles /lean on/off, syncs /budget with native CostGate, blocks over-budget prompts, and pauses persistent-mode", async () => {
		const cwd = tempDir.path();
		const agentDir = path.join(cwd, "agent-run");
		const settings = await Settings.init({ cwd, agentDir });
		const host = createMockHost(settings, [...CORE_LEAN_TOOLS, "lsp", "browser", "web_search"]);

		const persistentExt = createPersistentModeExtension({
			config: { defaultMaxRounds: 5, defaultMaxMinutes: 30, maxConsecutiveErrors: 3, maxParallelAgents: 2 },
		});
		persistentExt(host.pi as any);
		createFrostyExtensionWithOptions({ env: {} })(host.pi as any);
		await host.emit("session_start", { type: "session_start" });

		// Lean mode trims tools and persists snapshot
		await host.commands.get("lean").handler("on +lsp", host.ctx);
		expect(host.pi.getActiveTools()).toEqual([...CORE_LEAN_TOOLS, "lsp"]);
		expect(host.statuses.get("frosty-lean")).toContain("lean: 7/");
		expect(host.branch.some(e => e.customType === FROSTY_LEAN_ENTRY_TYPE)).toBe(true);

		await host.commands.get("lean").handler("off", host.ctx);
		expect(host.pi.getActiveTools()).toContain("browser");
		expect(host.statuses.get("frosty-lean")).toBeUndefined();

		// Set budget caps (both USD and tokens)
		await host.commands.get("budget").handler("set --warn-cost 1 --max-cost 5 --max-tokens 50k", host.ctx);
		expect(lookup("session.warnCost")!.get(settings)).toBe(1);
		expect(lookup("session.maxCost")!.get(settings)).toBe(5);
		expect(host.branch.some(e => e.customType === FROSTY_BUDGET_ENTRY_TYPE)).toBe(true);

		// Start persistent run on a direct human turn
		host.branch.push({ type: "message", message: { role: "user", content: "Run continuously" } });
		await host.emit("input", { type: "input", text: "Run continuously" });
		await host.emit("before_agent_start", { type: "before_agent_start", reason: "prompt", prompt: "Run continuously" });
		await host.tools.get("persistent_start").execute("c1", { objective: "Fix tests" }, undefined, undefined, host.ctx);

		// Push usage over the 50k token cap
		host.branch.push({
			type: "message",
			message: { role: "assistant", usage: { input: 52_000, output: 1_000, cost: { total: 0.25 } } },
		});
		await host.emit("turn_end", { type: "turn_end" });

		// Persistent mode's session_stop must pause cleanly with reason "budget-limit" instead of continuing
		const stopRes = await host.emit("session_stop", {
			type: "session_stop",
			last_assistant_message: { role: "assistant", stopReason: "stop" },
		});
		expect(stopRes).toBeUndefined();
		const pStatus = JSON.parse(
			(await host.tools.get("persistent_status").execute("c2", {}, undefined, undefined, host.ctx)).content[0].text,
		);
		expect(pStatus.status).toBe("paused");
		expect(pStatus.reason).toBe("budget-limit");

		// Over-budget human prompts are blocked, while slash commands stay allowed
		const blockedPrompt = await host.emit("input", { type: "input", text: "keep going" });
		expect(blockedPrompt).toEqual({ handled: true });
		const slashAllowed = await host.emit("input", { type: "input", text: "/spend" });
		expect(slashAllowed).toBeUndefined();

		// Tool calls are also blocked while over budget
		const blockedTool = await host.emit("tool_call", { type: "tool_call", toolName: "bash", input: {} });
		expect(blockedTool?.block).toBe(true);

		// /budget override lifts block for 1 turn
		await host.commands.get("budget").handler("override", host.ctx);
		expect(await host.emit("input", { type: "input", text: "one more turn" })).toBeUndefined();
		await host.emit("agent_end", { type: "agent_end", messages: [] });
		expect(await host.emit("input", { type: "input", text: "second turn" })).toEqual({ handled: true });

		// /spend and /frosty eco work cleanly
		await host.commands.get("spend").handler("", host.ctx);
		expect(host.notifications.at(-1)?.message).toContain("Prompt cache hit rate");
		expect(host.notifications.at(-1)?.message).toContain("recap.enabled=off");

		await host.commands.get("frosty").handler("eco", host.ctx);
		expect(host.pi.getActiveTools()).toEqual([...CORE_LEAN_TOOLS]);

		await host.emit("session_shutdown", { type: "session_shutdown" });
	});
});
