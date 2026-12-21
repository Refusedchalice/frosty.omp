import { describe, expect, it } from "bun:test";
import type { Context, ImageContent, Message, Model, TextContent, ToolResultMessage } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import {
	clampProviderContextImageBytes,
	clampProviderContextImages,
	ImageEvictionMemory,
} from "@oh-my-pi/pi-coding-agent/session/provider-image-budget";

const imagesIn = (messages: readonly Message[]): ImageContent[] =>
	messages.flatMap(message =>
		Array.isArray(message.content)
			? message.content.filter((block): block is ImageContent => block.type === "image")
			: [],
	);

const textsIn = (message: Message): string[] =>
	Array.isArray(message.content)
		? message.content.filter((block): block is TextContent => block.type === "text").map(block => block.text)
		: [message.content];

function makeToolResult(id: string, timestamp: number, images: ImageContent[]): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId: id,
		toolName: "shot",
		timestamp,
		isError: false,
		content: [{ type: "text", text: `result ${id}` }, ...images],
	};
}

describe("provider image eviction prefix stability (#23673)", () => {
	it("preserves the exact prompt prefix on text-only turns and retries after multi-batch count eviction (3 -> 3 -> 2 -> 0)", () => {
		const model = {
			id: "vision",
			provider: "custom",
			api: "openai-codex-responses",
			input: ["text", "image"],
			imageCountBudget: 5,
		} as unknown as Model;
		const evicted = new ImageEvictionMemory().for(model, 0);
		const messages: Message[] = [];

		const append = (count: number) => {
			const id = String(messages.length);
			const batch: ImageContent[] = Array.from({ length: count }, (_, i) => ({
				type: "image",
				mimeType: "image/png",
				data: Buffer.from(`${id}:${i}`).toString("base64"),
			}));
			messages.push(makeToolResult(id, messages.length, batch));
			return clampProviderContextImages({ systemPrompt: [], tools: [], messages: [...messages] }, model, 25, evicted)
				.messages;
		};

		append(3);
		append(3);
		const before = append(2);
		const rawBeforeRetry = [...messages];
		const retried = clampProviderContextImages(
			{ systemPrompt: [], tools: [], messages: rawBeforeRetry },
			model,
			25,
			evicted,
		).messages;
		const after = append(0);

		expect(imagesIn(before)).toHaveLength(5);
		expect(imagesIn(after)).toEqual(imagesIn(before));
		// Single combined omission notice already on call 3 (not [1 omitted] + [2 omitted]).
		expect(textsIn(before[0]!)).toEqual(["result 0", "[3 images omitted: provider image limit]"]);
		// Retrying the same raw input is idempotent.
		expect(retried).toEqual(before);
		// Appending a text-only turn keeps the entire prior message prefix byte-for-byte identical.
		expect(after.slice(0, before.length)).toEqual(before);
	});

	it("preserves the exact prompt prefix on text-only turns and retries after multi-batch inline-byte eviction", () => {
		// DeepSeek has a 40 MiB (41,943,040 B) inline-image byte budget with no separate body limit.
		// Using 10,000,000-char base64 images: 4 fit (40 MB <= 41.94 MB), 5 exceed (50 MB > 41.94 MB).
		const model = getBundledModel("deepseek", "deepseek-flash");
		const evicted = new ImageEvictionMemory().for(model, 0);
		const messages: Message[] = [];
		const makeTenMbImage = (tag: string): ImageContent => ({
			type: "image",
			mimeType: "image/png",
			data: `${tag}:${"A".repeat(10_000_000 - tag.length - 1)}`,
		});

		const append = (count: number) => {
			const id = String(messages.length);
			const batch = Array.from({ length: count }, (_, i) => makeTenMbImage(`${id}-${i}`));
			messages.push(makeToolResult(id, messages.length, batch));
			return clampProviderContextImageBytes(
				{ systemPrompt: [], tools: [], messages: [...messages] },
				model,
				25,
				evicted,
			).messages;
		};

		// Batch 1 (30 MB): fits.
		append(3);
		// Batch 2 (50 MB > 41.94 MB, step ~10.48 MB): evicts 2 images from result 0 (leaving 1 in result 0 + 2 in result 1).
		const afterBatch2 = append(2);
		expect(textsIn(afterBatch2[0]!)).toEqual(["result 0", "[2 images omitted: provider image limit]"]);

		// Batch 3 (+2 images -> 5 active = 50 MB): evicts the remaining 1 image from result 0 plus 1 from result 1.
		const before = append(2);
		const retried = clampProviderContextImageBytes(
			{ systemPrompt: [], tools: [], messages: [...messages] },
			model,
			25,
			evicted,
		).messages;
		// Batch 4 (text-only turn): must not rewrite result 0's omission notice.
		const after = append(0);

		expect(textsIn(before[0]!)).toEqual(["result 0", "[3 images omitted: provider image limit]"]);
		expect(textsIn(before[1]!)).toEqual(["result 1", "[1 image omitted: provider image limit]"]);
		expect(imagesIn(after)).toEqual(imagesIn(before));
		expect(retried).toEqual(before);
		expect(after.slice(0, before.length)).toEqual(before);
	});

	it("preserves prefix stability under body-limit byte clamping (MiniMax 120 MB / 128 MB)", () => {
		const model = getBundledModel("minimax", "MiniMax-M4");
		const evicted = new ImageEvictionMemory().for(model, 0);
		const messages: Message[] = [];
		const makeThirtyMbImage = (tag: string): ImageContent => ({
			type: "image",
			mimeType: "image/png",
			data: `${tag}:${"B".repeat(30_000_000 - tag.length - 1)}`,
		});

		const append = (count: number) => {
			const id = String(messages.length);
			const batch = Array.from({ length: count }, (_, i) => makeThirtyMbImage(`${id}-${i}`));
			messages.push(makeToolResult(id, messages.length, batch));
			return clampProviderContextImageBytes(
				{ systemPrompt: [], tools: [], messages: [...messages] },
				model,
				25,
				evicted,
			).messages;
		};

		// 3 * 30 MB = 90 MB (fits 120 MB).
		append(3);
		// +2 * 30 MB = 150 MB -> evicts 2 from result 0 (60 MB dropped -> 90 MB active).
		append(2);
		// +2 * 30 MB = 150 MB active -> evicts last image from result 0 + 1 from result 1.
		const before = append(2);
		const retried = clampProviderContextImageBytes(
			{ systemPrompt: [], tools: [], messages: [...messages] },
			model,
			25,
			evicted,
		).messages;
		const after = append(0);

		expect(textsIn(before[0]!)).toEqual(["result 0", "[3 images omitted: provider image limit]"]);
		expect(imagesIn(after)).toEqual(imagesIn(before));
		expect(retried).toEqual(before);
		expect(after.slice(0, before.length)).toEqual(before);
	});

	it("resets remembered evictions when the sent-form epoch advances", () => {
		const model = {
			id: "vision",
			provider: "custom",
			api: "openai-codex-responses",
			input: ["text", "image"],
			imageCountBudget: 2,
		} as unknown as Model;
		const memory = new ImageEvictionMemory();
		const epoch0 = memory.for(model, 0);

		const context: Context = {
			systemPrompt: [],
			tools: [],
			messages: [
				makeToolResult("0", 0, [
					{ type: "image", mimeType: "image/png", data: "aW1nMA==" },
					{ type: "image", mimeType: "image/png", data: "aW1nMQ==" },
					{ type: "image", mimeType: "image/png", data: "aW1nMg==" },
				]),
			],
		};

		clampProviderContextImages(context, model, 25, epoch0);
		expect(epoch0.size).toBe(1);

		// Same epoch returns the same memory set.
		expect(memory.for(model, 0)).toBe(epoch0);

		// New epoch (e.g. after compaction or prefix rewrite) starts fresh.
		const epoch1 = memory.for(model, 1);
		expect(epoch1).not.toBe(epoch0);
		expect(epoch1.size).toBe(0);
	});
});
