/**
 * Regression tests for upstream oh-my-pi issues fixed in frosty.omp:
 * - #22223: Devin protobuf `bytes` field (`Expected Uint8Array` after JSON round-trip)
 * - #22541: Unhandled `AbortError` rejection from fire-and-forget `dispatchSessionEvent`
 * - #22924: Zellij OSC 7501 `working` status cleared by OSC 133 prompt marks
 * - #22932: Idle sleep hold paused while waiting on blocking `ask`/approval dialogs
 * - #22960: `/prewalk restart` autocompleting model roles instead of file paths
 * - #22975: `/session info` omitting `Title: undefined` for unnamed sessions in RPC/ACP/subagent views
 * - #23082: RPC live `bash` `tool_execution_update` traces bounded and omitted for backgrounded jobs
 * - #23117: Kitty keyboard flags left active on exit in iTerm2 (`CSI = 0;1 u` reset when initial=0)
 * - #23128: `agents`/`claude` project walk canonicalizes symlinked `$HOME`
 * - #23340: Bounded `pendingShell` and `btwAside` terminal dock previews preserve live transcript rows
 * - #23373: `/mcp list` honors user `enabledServers` override on project-disabled servers
 * - #23390: ACP sessions propagate host `mcpManager` to `ToolSession` (`mcp://` reads and subagents)
 * - #23568: `grep` does not double-split semicolon list entries on whitespace
 * - #23574: Subagent provider abort with no error text does not falsely report `"Cancelled by caller"`
 * - Tokenizer resilience against non-iterable `message.content`
 */

import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Tokenizer } from "@oh-my-pi/pi-agent-core";
import { ChatMessagePromptSchema } from "@oh-my-pi/pi-catalog/discovery/devin-proto";
import { create, fromBinary, toBinary } from "@oh-my-pi/pi-catalog/discovery/protobuf";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import { jsx } from "@oh-my-pi/pi-tui";
import { createTestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";
import { getMCPConfigPath, getProjectDir, setProjectDir } from "@oh-my-pi/pi-utils";
import { getProjectPathCandidates } from "../../src/discovery/agents";
import { getProjectWalkDirs } from "../../src/discovery/helpers";
import { McpProtocolHandler } from "../../src/internal-urls/mcp-protocol";
import { MCPManager } from "../../src/mcp";
import { MCPCommandController } from "../../src/modes/controllers/mcp-command-controller";
import { RpcSessionEventForwarder } from "../../src/modes/rpc/rpc-session-events";
import { buildPrewalkArgumentCompletions } from "../../src/slash-commands/builtin-completions";
import { BUILTIN_SESSION_SLASH_COMMANDS } from "../../src/slash-commands/builtin-session";
import { GrepTool } from "../../src/tools/grep";
import { boundLiveWireShellTrace } from "../../src/tools/shell-viz";
import { Dock } from "../../src/ui/shell/dock";
import "../../src/ui/styles/dock/preview";
import {
	disposeProgramStatus,
	holdBlockedStatus,
	initProgramStatus,
	isBlockedByDialog,
	promptZonesEnabled,
	setProgramStatusEnabled,
	setRunStatus,
	subscribeBlockedStatus,
} from "../../src/utils/run-status";
import { captureTerminalWrites } from "../helpers/Ucodingagen27";
import { assistantText, executorOptions, fakeSession, mockCreateAgentSession } from "../helpers/ucodingagen9";

describe("upstream bug regressions fixed in frosty.omp", () => {
	const originalZellij = process.env.ZELLIJ;

	afterEach(() => {
		if (originalZellij === undefined) delete process.env.ZELLIJ;
		else process.env.ZELLIJ = originalZellij;
		disposeProgramStatus();
		vi.restoreAllMocks();
		AgentRegistry.resetGlobalForTests();
	});

	it("#22223: protobuf toBinary recovers Uint8Array bytes after JSON round-trip", () => {
		const orig = create(ChatMessagePromptSchema, {
			messageId: "m-1",
			prompt: "hello",
			geminiThoughtSignature: new Uint8Array([1, 2, 3, 255]),
		});
		const jsonRoundTripped = JSON.parse(JSON.stringify(orig));
		expect(jsonRoundTripped.geminiThoughtSignature instanceof Uint8Array).toBe(false);

		const bytes = toBinary(ChatMessagePromptSchema, jsonRoundTripped);
		const decoded = fromBinary(ChatMessagePromptSchema, bytes);
		expect(Array.from(decoded.geminiThoughtSignature)).toEqual([1, 2, 3, 255]);

		// Empty Uint8Array serialized as `{}` also recovers cleanly
		const emptyRoundTripped = JSON.parse(
			JSON.stringify(create(ChatMessagePromptSchema, { messageId: "m-2", prompt: "hi" })),
		);
		const emptyDecoded = fromBinary(ChatMessagePromptSchema, toBinary(ChatMessagePromptSchema, emptyRoundTripped));
		expect(emptyDecoded.geminiThoughtSignature.byteLength).toBe(0);

		// Buffer JSON shape `{ type: "Buffer", data: [...] }` recovers cleanly
		const bufferShaped = {
			...emptyRoundTripped,
			geminiThoughtSignature: { type: "Buffer", data: [10, 20, 30] },
		};
		const bufDecoded = fromBinary(ChatMessagePromptSchema, toBinary(ChatMessagePromptSchema, bufferShaped));
		expect(Array.from(bufDecoded.geminiThoughtSignature)).toEqual([10, 20, 30]);

		// Genuinely invalid objects still fail loudly
		expect(() =>
			toBinary(ChatMessagePromptSchema, { ...emptyRoundTripped, geminiThoughtSignature: { bad: "nope" } } as any),
		).toThrow("Expected Uint8Array");
	});

	it("Tokenizer does not crash when assistant message.content is non-iterable", () => {
		const tokenizer = new Tokenizer();
		const malformed = {
			role: "assistant",
			content: "raw-string-content" as unknown as [],
			api: "openai-completions",
			provider: "openai",
			model: "gpt-4o",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: Date.now(),
		};
		expect(() => tokenizer.countMessage(malformed as any)).not.toThrow();
	});

	it("#22924: suppresses OSC 133 prompt zones under Zellij while OSC 7501 working/blocked is active", () => {
		const { restore } = captureTerminalWrites();
		try {
			process.env.ZELLIJ = "1";
			initProgramStatus();
			setProgramStatusEnabled(true);
			setRunStatus({ state: "idle" });
			expect(promptZonesEnabled()).toBe(true);

			setRunStatus({ state: "working" });
			expect(promptZonesEnabled()).toBe(false);

			setRunStatus({ state: "idle" });
			expect(promptZonesEnabled()).toBe(true);
		} finally {
			restore();
		}
	});

	it("#22932: subscribeBlockedStatus notifies transitions for overlapping blocking user dialogs", () => {
		initProgramStatus();
		const events: boolean[] = [];
		const unsub = subscribeBlockedStatus(blocked => events.push(blocked));
		try {
			expect(isBlockedByDialog()).toBe(false);
			const releaseAsk = holdBlockedStatus({ state: "blocked", kind: "question", msg: "Pick option" });
			expect(isBlockedByDialog()).toBe(true);
			expect(events).toEqual([true]);

			const releaseApproval = holdBlockedStatus({ state: "blocked", kind: "permission", msg: "Run bash" });
			expect(isBlockedByDialog()).toBe(true);
			expect(events).toEqual([true]);

			releaseAsk();
			expect(isBlockedByDialog()).toBe(true);
			expect(events).toEqual([true]);

			releaseApproval();
			expect(isBlockedByDialog()).toBe(false);
			expect(events).toEqual([true, false]);
		} finally {
			unsub();
		}
	});

	it("#22960: /prewalk autocomplete completes model roles for [into] and restart [from] [into]", () => {
		const settings = Settings.isolated({
			modelRoles: {
				plan: "anthropic/claude-opus-4-6",
				smol: "openai/gpt-5-mini",
				default: "anthropic/claude-sonnet-4-6",
			},
		});
		const runtime = { ctx: { settings } } as any;
		const subs = [
			{ name: "restart", description: "Restart prewalk", usage: "[from] [into]" },
			{ name: "off", description: "Cancel prewalk" },
		];
		const complete = buildPrewalkArgumentCompletions(subs, runtime);

		const atPlan = complete("@pl");
		expect(atPlan?.map(i => i.value)).toEqual(["@plan "]);

		const restartFrom = complete("restart @pl");
		expect(restartFrom?.map(i => i.value)).toEqual(["restart @plan "]);

		const restartFromWithEffort = complete("restart @pl:high");
		expect(restartFromWithEffort?.map(i => i.value)).toEqual(["restart @plan:high "]);

		const restartInto = complete("restart @plan @sm");
		expect(restartInto?.map(i => i.value)).toEqual(["restart @plan @smol "]);

		const restartBare = complete("restart plan sm");
		expect(restartBare?.map(i => i.value)).toEqual(["restart plan smol "]);

		// Extra third positional arg does not return stale matches
		expect(complete("restart @plan @smol extra")).toBeNull();
	});

	it("#23128: getProjectWalkDirs and agents project walk skip symlinked $HOME and stop there", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "frosty-23128-"));
		try {
			const realHome = path.join(root, "var-home", "user");
			const symlinkHome = path.join(root, "home-link");
			const subCwd = path.join(realHome, "scratch");
			await fs.mkdir(subCwd, { recursive: true });
			await fs.symlink(realHome, symlinkHome);

			const canonicalCwd = await fs.realpath(subCwd);
			const canonicalHome = await fs.realpath(realHome);
			const ctx = {
				cwd: canonicalCwd,
				home: symlinkHome,
				repoRoot: null,
			} as any;

			const walkDirs = getProjectWalkDirs(ctx);
			expect(walkDirs).toEqual([canonicalCwd]);

			const candidates = getProjectPathCandidates(ctx, "AGENTS.md");
			expect(candidates).toEqual([
				path.join(canonicalCwd, ".agent", "AGENTS.md"),
				path.join(canonicalCwd, ".agents", "AGENTS.md"),
			]);
			// Must never include home's ~/.agents or climb to root/parent
			expect(candidates.some(p => p.startsWith(path.join(canonicalHome, ".agents")))).toBe(false);
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	});

	it.each(["inline", "fullscreen"] as const)(
		"#23340: bounded pendingShell and btwAside previews keep live transcript visible in %s mode",
		screen => {
			for (const slotName of ["pendingShell", "btwAside"] as const) {
				const dock = new Dock();
				dock.slot(slotName).set(() =>
					jsx("col", {
						children: Array.from({ length: 22 }, (_, i) => jsx("text", { text: `preview-line-${i + 1}` })),
					}),
				);
				dock.slot("composer").set(() => jsx("text", { text: "❯ composer" }));

				const term = createTestTerminal(
					() => ({
						main: [jsx("text", { text: "LIVE_AGENT_OUTPUT_MARKER" })],
						dock: dock.terminalViews(),
					}),
					{ columns: 80, rows: 24, screen: () => screen },
				);
				try {
					const rendered =
						screen === "fullscreen" ? (term.fullscreen() ?? []).join("\n") : term.screen().join("\n");
					expect(rendered).toContain("LIVE_AGENT_OUTPUT_MARKER");
					expect(rendered).toContain("❯ composer");
					expect(rendered).toContain("more line");
				} finally {
					term.dispose();
				}
			}

			// Both slots overflowing at once on 80x24 must still keep live transcript visible
			const bothDock = new Dock();
			for (const slotName of ["pendingShell", "btwAside"] as const) {
				bothDock.slot(slotName).set(() =>
					jsx("col", {
						children: Array.from({ length: 22 }, (_, i) => jsx("text", { text: `${slotName}-${i + 1}` })),
					}),
				);
			}
			bothDock.slot("composer").set(() => jsx("text", { text: "❯ composer" }));
			const bothTerm = createTestTerminal(
				() => ({
					main: [jsx("text", { text: "LIVE_AGENT_OUTPUT_BOTH" })],
					dock: bothDock.terminalViews(),
				}),
				{ columns: 80, rows: 24, screen: () => screen },
			);
			try {
				const rendered =
					screen === "fullscreen" ? (bothTerm.fullscreen() ?? []).join("\n") : bothTerm.screen().join("\n");
				expect(rendered).toContain("LIVE_AGENT_OUTPUT_BOTH");
				expect(rendered).toContain("❯ composer");
			} finally {
				bothTerm.dispose();
			}
		},
	);

	it("#23568: grep does not turn a missing spaced entry in a semicolon list into a recursive directory search", async () => {
		const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "frosty-23568-"));
		try {
			await fs.mkdir(path.join(cwd, "notes"), { recursive: true });
			await fs.writeFile(path.join(cwd, "one.md"), "MARK-one\n");
			await fs.writeFile(path.join(cwd, "notes", "unrelated.md"), "MARK-unrelated\n");
			await fs.writeFile(path.join(cwd, "notes", "wanted.md"), "MARK-notes-wanted\n");
			await fs.writeFile(path.join(cwd, "wanted.md"), "MARK-root-wanted\n");

			const tool = new GrepTool({
				cwd,
				settings: Settings.isolated(),
				getSessionFile: () => null,
				getSessionSpawns: () => null,
				hasUI: false,
			} as any);

			const missingEntry = await tool.execute("s1", { pattern: "MARK-", path: "one.md;notes/ wanted.md" });
			const missingText = missingEntry.content.map(c => (c.type === "text" ? c.text : "")).join("\n");
			expect(missingText).toContain("MARK-one");
			expect(missingText).not.toContain("MARK-unrelated");
			expect(missingText).not.toContain("MARK-root-wanted");

			// Valid semicolon pair still finds both files
			const validPair = await tool.execute("s2", { pattern: "MARK-", path: "one.md;notes/wanted.md" });
			const validText = validPair.content.map(c => (c.type === "text" ? c.text : "")).join("\n");
			expect(validText).toContain("MARK-one");
			expect(validText).toContain("MARK-notes-wanted");
			expect(validText).not.toContain("MARK-unrelated");
		} finally {
			await fs.rm(cwd, { recursive: true, force: true });
		}
	});

	it("#23574: subagent provider abort without error text does not falsely report Cancelled by caller", async () => {
		for (const errorMessage of [undefined, "", "   "]) {
			const fake = fakeSession({
				onPrompt: f => {
					f.say({
						...assistantText(""),
						stopReason: "aborted",
						...(errorMessage !== undefined ? { errorMessage } : {}),
					});
				},
			});
			mockCreateAgentSession(fake.session);
			const res = await runSubprocess(executorOptions({ settings: Settings.isolated() }));
			expect(res.aborted).toBe(true);
			expect(res.exitCode).toBe(1);
			expect(res.abortReason).toBe("Request was aborted");
			expect(res.abortReason).not.toBe("Cancelled by caller");
		}

		// Real mid-run caller signal abort still reports Cancelled by caller (empty reason) or custom reason
		const emptyReasonController = new AbortController();
		const fakeCallerAbort = fakeSession({
			onPrompt: f => {
				emptyReasonController.abort("");
				f.say({ ...assistantText(""), stopReason: "aborted" });
			},
		});
		mockCreateAgentSession(fakeCallerAbort.session);
		const callerRes = await runSubprocess(
			executorOptions({ settings: Settings.isolated(), signal: emptyReasonController.signal }),
		);
		expect(callerRes.aborted).toBe(true);
		expect(callerRes.abortReason).toBe("Cancelled by caller");

		const customReasonController = new AbortController();
		const fakeCustomAbort = fakeSession({
			onPrompt: f => {
				customReasonController.abort("user cancelled");
				f.say({ ...assistantText(""), stopReason: "aborted" });
			},
		});
		mockCreateAgentSession(fakeCustomAbort.session);
		const customRes = await runSubprocess(
			executorOptions({ settings: Settings.isolated(), signal: customReasonController.signal }),
		);
		expect(customRes.aborted).toBe(true);
		expect(customRes.abortReason).toBe("user cancelled");
	});

	it("#23373: /mcp list shows connected status for a project-disabled server force-enabled by user enabledServers", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "frosty-23373-"));
		const origAgentDir = process.env.PI_CODING_AGENT_DIR;
		const origProjectDir = getProjectDir();
		try {
			const agentDir = path.join(root, "agent");
			const projectDir = path.join(root, "project");
			await fs.mkdir(projectDir, { recursive: true });
			process.env.PI_CODING_AGENT_DIR = agentDir;
			setProjectDir(projectDir);
			const userConfigPath = getMCPConfigPath("user", projectDir);
			const projectConfigPath = getMCPConfigPath("project", projectDir);
			await fs.mkdir(path.dirname(userConfigPath), { recursive: true });
			await fs.mkdir(path.dirname(projectConfigPath), { recursive: true });
			await fs.writeFile(
				projectConfigPath,
				JSON.stringify({
					mcpServers: {
						github: { type: "http", url: "https://example.invalid/mcp", enabled: false },
						disabledOnly: { type: "http", url: "https://example.invalid/off", enabled: false },
					},
				}),
			);
			await fs.writeFile(userConfigPath, JSON.stringify({ enabledServers: ["github"] }));

			let renderedBody = "";
			const controller = new MCPCommandController({
				mcpManager: {
					listServers: () => [],
					getAllServerNames: () => ["github"],
					getSource: () => undefined,
					getBuiltinDrops: () => new Map(),
					getConnectionStatus: (name: string) => (name === "github" ? "connected" : "disconnected"),
					getServerRuntime: () => undefined,
				},
				showCommandReport: ({ body }: { title: string; body: () => unknown }) => {
					const term = createTestTerminal(() => ({ main: [body() as any] }), { columns: 120, rows: 30 });
					try {
						renderedBody = term.screen().join("\n");
					} finally {
						term.dispose();
					}
				},
				showError: (msg: string) => {
					throw new Error(`Unexpected /mcp list error: ${msg}`);
				},
			} as any);

			await controller.handle("/mcp list");
			expect(renderedBody).toContain("github");
			expect(renderedBody).toMatch(/github[^\n]*connected/);
			expect(renderedBody).not.toMatch(/github[^\n]*inactive/);
			expect(renderedBody).toMatch(/disabledOnly[^\n]*inactive/);
		} finally {
			setProjectDir(origProjectDir);
			if (origAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = origAgentDir;
			await fs.rm(root, { recursive: true, force: true });
		}
	});

	it("#23390: McpProtocolHandler resolves mcp:// via session.mcpManager when global MCPManager is unset (ACP)", async () => {
		const prevGlobal = MCPManager.instance();
		MCPManager.setInstance(undefined);
		try {
			const handler = new McpProtocolHandler();
			const fakeManager = {
				getConnectedServers: () => ["echo"],
				getServerResources: (name: string) =>
					name === "echo"
						? { resources: [{ uri: "echo://hello", name: "hello", mimeType: "text/plain" }], templates: [] }
						: undefined,
				ensureServerResources: async () => {},
				waitForPendingConnections: async () => {},
				readServerResource: async (_server: string, uri: string) => ({
					contents: [{ uri, mimeType: "text/plain", text: "from-acp-session-mcp" }],
				}),
			};
			const url = Object.assign(new URL("mcp://echo://hello"), {
				rawHost: "echo:",
				rawPathname: "//hello",
				rawSearch: "",
				rawHash: "",
			}) as any;
			const res = await handler.resolve(url, { session: { mcpManager: fakeManager } as any });
			expect(res.content).toBe("from-acp-session-mcp");
		} finally {
			MCPManager.setInstance(prevGlobal as any);
		}
	});

	it("#22975: /session info omits Title row when session is unnamed and includes it when named", async () => {
		const spec = BUILTIN_SESSION_SLASH_COMMANDS.find(cmd => cmd.name === "session");
		expect(spec).toBeDefined();
		const outputs: string[] = [];
		const makeRuntime = (sessionName: string | undefined) =>
			({
				cwd: "/tmp/work",
				session: {
					sessionId: "sess-1",
					sessionName,
					isUltrafastModeEnabled: () => false,
					isFastModeEnabled: () => false,
					isSlowModeEnabled: () => false,
					getAnthropicSlowModeLabel: () => undefined,
					getEvalPreludes: () => [],
					settings: Settings.isolated({}),
				},
				sessionManager: {},
				output: async (text: string) => {
					outputs.push(text);
				},
			}) as any;

		await spec!.handle!({ name: "session", args: "info", raw: "/session info" } as any, makeRuntime(undefined));
		expect(outputs[0]).toContain("Session: sess-1");
		expect(outputs[0]).not.toContain("Title:");
		expect(outputs[0]).not.toContain("undefined");

		await spec!.handle!({ name: "session", args: "info", raw: "/session info" } as any, makeRuntime("Release notes"));
		expect(outputs[1]).toContain("Title: Release notes");
	});

	it("#23082: RPC live tool_execution_update bounds oversized shell trace history and strips backgrounded traces", () => {
		const bigHistory = Array.from({ length: 1_000 }, (_, i) => ({
			t_ns: i,
			unit: 0,
			node: 0,
			kind: "state",
			state: "done",
			argv: ["git", "merge-base", "--is-ancestor", "HEAD", `${"a".repeat(80)}-${i}`],
		}));
		const hugeTrace = {
			v: 1,
			seq: 1,
			t_ns: 100,
			script: "for i in $(seq 1 1000); do echo $i; done",
			units: [{ id: 0, source: "echo", nodes: [{ id: 0, kind: "cmd", argv: ["echo", "live-val"] }] }],
			history: bigHistory,
		} as any;

		// Direct helper preserves live node argv while bounding replay history under 32 KiB.
		const bounded = boundLiveWireShellTrace(hugeTrace)!;
		expect(bounded).toBeDefined();
		expect(bounded.historyTruncated).toBe(true);
		expect(bounded.units[0]!.nodes[0]!.argv).toEqual(["echo", "live-val"]);
		expect(Buffer.byteLength(JSON.stringify(bounded.history))).toBeLessThanOrEqual(32 * 1024 + 512);

		// Forwarder bounds foreground live traces and strips traces from running backgrounded jobs.
		const emitted: any[] = [];
		const forwarder = new RpcSessionEventForwarder(frame => emitted.push(frame));
		forwarder.forward({
			type: "tool_execution_update",
			toolCallId: "tc-fg",
			toolName: "bash",
			args: { command: "loop" },
			partialResult: { content: [{ type: "text", text: "running" }], details: { trace: hugeTrace } },
		} as any);
		forwarder.forward({
			type: "tool_execution_update",
			toolCallId: "tc-bg",
			toolName: "bash",
			args: { command: "loop" },
			partialResult: {
				content: [{ type: "text", text: "running" }],
				details: { trace: hugeTrace, async: { state: "running", jobId: "loop-1", type: "bash" } },
			},
		} as any);

		expect(emitted).toHaveLength(2);
		expect(emitted[0].partialResult.details.trace.historyTruncated).toBe(true);
		expect(emitted[0].partialResult.details.trace.history.length).toBeLessThan(bigHistory.length);
		expect(emitted[1].partialResult.details.trace).toBeUndefined();
		expect(emitted[1].partialResult.details.async).toEqual({ state: "running", jobId: "loop-1", type: "bash" });
	});
});
