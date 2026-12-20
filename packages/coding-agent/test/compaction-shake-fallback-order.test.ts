import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { Agent, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import * as compactionModule from "@oh-my-pi/pi-agent-core/compaction";
import type { AssistantMessage, Context, Message, Model } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionMaintenance, type SessionMaintenanceHost } from "@oh-my-pi/pi-coding-agent/session/session-maintenance";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";

const usage = (input: number, output: number): AssistantMessage["usage"] => ({
	input,
	output,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: input + output,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
});

const userMessage = (text: string, timestamp: number): Message => ({
	role: "user",
	content: [{ type: "text", text }],
	timestamp,
});

function createTextOnlyModel(): Model {
	const base = createMockModel("mock-text");
	return {
		...base,
		name: "Mock Text",
		input: ["text"],
		contextWindow: 100_000,
		maxTokens: 4_096,
	};
}

describe("auto-shake fallback order (#19603)", () => {
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let sessionManager: SessionManager;
	let agent: Agent;
	let model: Model;

	beforeEach(async () => {
		authStorage = await AuthStorage.create(":memory:");
		authStorage.keys.setRuntime("openai", "test-key");
		modelRegistry = new ModelRegistry(authStorage);
		model = createTextOnlyModel();
		sessionManager = SessionManager.inMemory("/tmp/omp-shake-fallback");
		agent = new Agent({
			convertToLlm: compactionModule.defaultConvertToLlm,
			initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
		});

		const now = Date.now();
		const text = "conversation ".repeat(4_000);
		sessionManager.appendMessage(userMessage(text, now - 10));
		sessionManager.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: "response ".repeat(4_000) }],
			api: model.api,
			provider: model.provider,
			model: model.id,
			stopReason: "stop",
			usage: usage(60_000, 100),
			timestamp: now - 9,
		});
		sessionManager.appendMessage(userMessage(text, now - 8));
		sessionManager.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: "final response" }],
			api: model.api,
			provider: model.provider,
			model: model.id,
			stopReason: "stop",
			usage: usage(60_000, 100),
			timestamp: now - 7,
		});
		agent.replaceMessages(sessionManager.buildSessionContext().messages);
	});

	afterEach(() => {
		authStorage?.close();
		vi.restoreAllMocks();
	});

	function createMaintenance(overrides: Record<string, unknown> = {}) {
		const startedActions: string[] = [];
		const settings = Settings.isolated({
			"compaction.enabled": true,
			"compaction.autoContinue": false,
			"compaction.asyncEnabled": false,
			"compaction.keepRecentTokens": 1,
			"compaction.methodOrder": ["remote", "snapcompact", "handoff", "shake", "soft"],
			"compaction.thresholdPercent": 50,
			"contextPromotion.enabled": false,
		});
		const fields: Record<string, unknown> = {
			agent,
			sessionManager,
			settings,
			modelRegistry,
			extensionRunner: undefined,
			sideStreamFn: async () => {
				throw new Error("compact stub should run instead");
			},
			providerSessionState: new Map(),
			model: () => model,
			promptGeneration: () => 0,
			hasExperimentalContextRolloverTools: () => false,
			sessionId: () => sessionManager.getSessionId(),
			messages: () => agent.state.messages,
			baseSystemPrompt: () => ["Test"],
			planReferencePath: () => "",
			nonMessageTokenSource: () => ({}),
			emitSessionEvent: async (event: { type: string; action?: string }) => {
				if (event.type === "auto_compaction_start" && event.action) startedActions.push(event.action);
			},
			persistTurnMessagesForMidRunCompaction: async () => false,
			buildDisplaySessionContext: () => sessionManager.buildSessionContext(),
			replaceMessagesFromSessionContext: (messages: AgentMessage[]) => agent.replaceMessages(messages),
			convertToLlmForSideRequest: (messages: AgentMessage[]) => messages,
			buildLiveProviderContext: async (): Promise<Context> => ({ messages: [] }),
			obfuscateTextForProvider: (text: string | undefined) => text,
			obfuscatePreparationForProvider: <T>(preparation: T) => preparation,
			shake: async () => ({
				toolResultsElided: 0,
				thinkingBlocksDropped: 0,
				imagesDropped: 0,
				tokensFreed: 0,
				usedSpotlight: false,
			}),
			dropImages: async () => ({ removed: 0 }),
			runRecoveryCompactionWithRollback: async () => ({ continuationScheduled: false }),
			...overrides,
		};
		const host = new Proxy(fields, {
			get: (target, key) => (typeof key !== "string" || key in target ? target[key as string] : () => undefined),
		}) as unknown as SessionMaintenanceHost;
		return { maintenance: new SessionMaintenance(host), startedActions };
	}

	it("restarts from top of methodOrder on failed auto-shake so unattempted handoff runs ahead of soft", async () => {
		let handoffCalls = 0;
		const { maintenance, startedActions } = createMaintenance({
			generateHandoffDocument: async () => {
				handoffCalls++;
				return "Handoff summary document for continuation.";
			},
		});

		// Enter at index 3 ("shake") in ["remote", "snapcompact", "handoff", "shake", "soft"].
		await maintenance.runAutoCompaction("threshold", false, {
			autoContinue: false,
			methodIndex: 3,
			triggerContextTokens: 60_000,
		});

		expect(handoffCalls).toBe(1);
		expect(startedActions).toEqual(["shake", "handoff"]);
	});

	it("does not retry an already-failed handoff after shake also falls back, advancing cleanly to soft", async () => {
		let handoffCalls = 0;
		const compactSpy = vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => ({
			summary: "Soft fallback summary",
			shortSummary: "Soft fallback",
			firstKeptEntryId: preparation.firstKeptEntryId,
			tokensBefore: preparation.tokensBefore,
		}));
		const { maintenance, startedActions } = createMaintenance({
			generateHandoffDocument: async () => {
				handoffCalls++;
				return undefined;
			},
		});

		await maintenance.runAutoCompaction("threshold", false, {
			autoContinue: false,
			triggerContextTokens: 60_000,
		});

		// remote & snapcompact are unusable on text-only mock -> handoff fails -> shake fails -> soft succeeds (never loops back)
		expect(handoffCalls).toBe(1);
		expect(compactSpy).toHaveBeenCalledTimes(1);
		expect(startedActions).toEqual(["handoff", "shake", "context-full"]);
	});
});
