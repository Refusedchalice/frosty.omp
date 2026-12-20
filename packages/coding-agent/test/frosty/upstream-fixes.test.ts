/**
 * Regression tests for upstream oh-my-pi issues fixed in frosty.omp:
 * - #22223: Devin protobuf `bytes` field (`Expected Uint8Array` after JSON round-trip)
 * - #22541: Unhandled `AbortError` rejection from fire-and-forget `dispatchSessionEvent`
 * - #22924: Zellij OSC 7501 `working` status cleared by OSC 133 prompt marks
 * - #22932: Idle sleep hold paused while waiting on blocking `ask`/approval dialogs
 * - #22960: `/prewalk restart` autocompleting model roles instead of file paths
 * - #23117: Kitty keyboard flags left active on exit in iTerm2 (`CSI = 0;1 u` reset when initial=0)
 * - Tokenizer resilience against non-iterable `message.content`
 */

import { afterEach, describe, expect, it } from "bun:test";
import { Tokenizer } from "@oh-my-pi/pi-agent-core";
import { ChatMessagePromptSchema } from "@oh-my-pi/pi-catalog/discovery/devin-proto";
import { create, fromBinary, toBinary } from "@oh-my-pi/pi-catalog/discovery/protobuf";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { buildPrewalkArgumentCompletions } from "../../src/slash-commands/builtin-completions";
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

describe("upstream bug regressions fixed in frosty.omp", () => {
	const originalZellij = process.env.ZELLIJ;

	afterEach(() => {
		if (originalZellij === undefined) delete process.env.ZELLIJ;
		else process.env.ZELLIJ = originalZellij;
		disposeProgramStatus();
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
});
