import { expect, it } from "bun:test";
import type { ResponseStreamEvent } from "@oh-my-pi/pi-ai/providers/openai-responses-wire";
import { processResponsesStream } from "@oh-my-pi/pi-ai/providers/openai-shared";
import type { AssistantMessage } from "@oh-my-pi/pi-ai/types";
import { createOpenAIResponsesHistoryPayload } from "@oh-my-pi/pi-ai/utils";
import { replayableToolCallArguments } from "@oh-my-pi/pi-ai/utils/tool-call-arguments";
import { assistantMessage, replayInput, responsesModel, toolResult, type WireItem } from "./helpers/tai4";

const model = responsesModel({
	id: "anthropic/claude-sonnet-5.5",
	provider: "openrouter",
	baseUrl: "https://openrouter.ai/api/v1",
});

function functionCallEvents(outputIndex: number, callId: string, name: string, args: string): unknown[] {
	const item = { type: "function_call", id: `fc_${callId}`, call_id: callId, name };
	return [
		{ type: "response.output_item.added", output_index: outputIndex, item: { ...item, arguments: "" } },
		{ type: "response.function_call_arguments.delta", output_index: outputIndex, item_id: item.id, delta: args },
		{ type: "response.function_call_arguments.done", output_index: outputIndex, item_id: item.id, arguments: args },
		{ type: "response.output_item.done", output_index: outputIndex, item: { ...item, arguments: args } },
	];
}

/** Streams the given function calls into a fresh assistant message carrying their native history. */
async function streamCalls(...calls: Array<[callId: string, name: string, args: string]>) {
	const output = assistantMessage(model, []);
	const nativeItems: WireItem[] = [];
	async function* events(): AsyncIterable<ResponseStreamEvent> {
		for (const [index, call] of calls.entries())
			for (const event of functionCallEvents(index, ...call)) yield event as ResponseStreamEvent;
	}
	await processResponsesStream(events(), output, { push: () => {}, end: () => {} } as never, model, {
		onOutputItemDone: item => nativeItems.push(item as unknown as WireItem),
	});
	output.providerPayload = createOpenAIResponsesHistoryPayload(model.provider, nativeItems);
	return { output, nativeItems };
}

function replayWithResults(output: AssistantMessage, failing?: string): WireItem[] {
	const results = output.content.flatMap(block =>
		block.type === "toolCall"
			? [toolResult(block.id, block.name, `${block.name} output`, { isError: block.name === failing })]
			: [],
	);
	return replayInput(model, [output, ...results], { reasoning: "high" });
}

it("replays a lenient-repaired function call with the arguments that were executed", async () => {
	// Invalid JSON as streamed by OpenRouter/Claude for a strict nullable arg (#14155).
	const { output } = await streamCalls(
		["call_read", "read", JSON.stringify({ path: "." })],
		["call_bash", "bash", '{"command": "pwd; ls -a", "name": , "ready": null}'],
	);
	const bash = output.content.find(block => block.type === "toolCall" && block.name === "bash");
	if (bash?.type !== "toolCall") throw new Error("expected bash tool call");

	const input = replayWithResults(output);
	const bashCall = input.find(item => item.type === "function_call" && item.call_id === "call_bash");
	expect(JSON.parse(String(bashCall?.arguments))).toEqual(bash.arguments);
	expect(input.at(-1)).toMatchObject({ type: "function_call_output", call_id: "call_bash" });
	expect(JSON.stringify(input)).not.toContain("Orphan");
});

it("replays an unrepairable function call with its parse diagnostic so the tool result stays paired", async () => {
	// Invalid JSON the lenient parser cannot repair; the tool answered with a validation error (#15568).
	const brokenArgs = '{"tasks": [{"task": "x" "y"}]] }}';
	const { output } = await streamCalls(
		["call_bash", "bash", JSON.stringify({ command: "pwd" })],
		["call_task", "task", brokenArgs],
	);

	const input = replayWithResults(output, "task");
	const taskCall = input.find(item => item.type === "function_call" && item.call_id === "call_task");
	expect(JSON.parse(String(taskCall?.arguments))).toEqual({ __parseError: expect.any(String), __rawJson: brokenArgs });
	expect(input.at(-1)).toMatchObject({ type: "function_call_output", call_id: "call_task" });
	expect(JSON.stringify(input)).not.toContain("Orphan");
});

it("does not crash on a relaxed scalar function-call argument", async () => {
	const { output, nativeItems } = await streamCalls(["call_scalar", "bash", "'hello'"]);

	const toolCall = output.content.find(block => block.type === "toolCall");
	if (toolCall?.type !== "toolCall") throw new Error("expected a finalized toolCall block");
	expect(JSON.stringify(toolCall.arguments)).toBe('"hello"');
	const nativeCall = nativeItems.find(item => item.type === "function_call");
	expect(JSON.parse(String(nativeCall?.arguments))).toBe("hello");
});

it("compacts oversized insignificant JSON whitespace on replay while preserving string spaces and huge values (#22900)", async () => {
	const raw = `{"value":"a  b",${" ".repeat(1_048_576)}"n":1}`;
	const executed = JSON.parse(raw) as Record<string, unknown>;
	expect(replayableToolCallArguments(raw, executed)).toBe('{"value":"a  b","n":1}');

	// Already-persisted history items with oversized JSON whitespace also compact cleanly on replay.
	const persisted: AssistantMessage = assistantMessage(model, [
		{ type: "toolCall", id: "call_ws|fc_call_ws", name: "bash", arguments: executed },
	]);
	persisted.providerPayload = createOpenAIResponsesHistoryPayload(model.provider, [
		{ type: "function_call", id: "fc_call_ws", call_id: "call_ws", name: "bash", arguments: raw },
	]);
	const input = replayWithResults(persisted);
	const replayedCall = input.find(item => item.type === "function_call" && item.call_id === "call_ws");
	expect(replayedCall?.arguments).toBe('{"value":"a  b","n":1}');
	expect(input.at(-1)).toMatchObject({ type: "function_call_output", call_id: "call_ws" });

	// Genuinely oversized string values are never silently truncated; normal formatted JSON stays verbatim.
	const genuineHuge = JSON.stringify({ value: "x".repeat(1_050_000) });
	expect(replayableToolCallArguments(genuineHuge, JSON.parse(genuineHuge) as Record<string, unknown>)).toBe(
		genuineHuge,
	);
	const normalPretty = '{\n  "value": "a  b",\n  "n": 1\n}';
	expect(replayableToolCallArguments(normalPretty, executed)).toBe(normalPretty);
});
