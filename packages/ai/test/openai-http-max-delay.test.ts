/**
 * Regression test for can1357/oh-my-pi#23550 (reported by @aaronjmars):
 * `postOpenAIStream` and OpenAI-wire providers (`openai-completions`,
 * `openai-responses`) must forward `retry.maxDelayMs` (`maxRetryDelayMs`) to
 * `fetchWithRetry` so a 429 Retry-After exceeding the cap surfaces on attempt 1.
 */
import { describe, expect, it } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { streamSimple } from "../src/stream";
import type { Context } from "../src/types";
import { OpenAIHttpError, postOpenAIStream } from "../src/utils/openai-http";

function rateLimitFetch(retryAfterSeconds: string) {
	let calls = 0;
	const fetchImpl = (async () => {
		calls++;
		return new Response(JSON.stringify({ error: { message: "rate limited" } }), {
			status: 429,
			statusText: "Too Many Requests",
			headers: { "content-type": "application/json", "retry-after": retryAfterSeconds },
		});
	}) as unknown as typeof fetch;
	return { fetchImpl, getCalls: () => calls };
}

describe("OpenAI transport retry.maxDelayMs cap (#23550)", () => {
	it("surfaces 429 on attempt 1 when Retry-After exceeds maxDelayMs", async () => {
		const { fetchImpl, getCalls } = rateLimitFetch("59");
		const start = Date.now();
		let caught: unknown;
		try {
			await postOpenAIStream({
				url: "https://example.invalid/v1/chat/completions",
				headers: {},
				body: { model: "test", messages: [] },
				signal: new AbortController().signal,
				fetch: fetchImpl,
				maxDelayMs: 20_000,
			});
		} catch (error) {
			caught = error;
		}
		expect(Date.now() - start).toBeLessThan(5_000);
		expect(getCalls()).toBe(1);
		expect(caught).toBeInstanceOf(OpenAIHttpError);
		expect((caught as OpenAIHttpError).status).toBe(429);
	});

	it.each(["openai-completions", "openai-responses"] as const)(
		"forwards maxRetryDelayMs through %s without sleeping past the cap",
		async api => {
			const { fetchImpl, getCalls } = rateLimitFetch("59");
			const model = buildModel({
				id: "gpt-4o-mini",
				name: "gpt-4o-mini",
				api,
				provider: "openai",
				baseUrl: "https://example.invalid/v1",
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 128_000,
				maxTokens: 4096,
			});
			const context: Context = { messages: [{ role: "user", content: "hi", timestamp: Date.now() }] };
			const start = Date.now();
			const eventStream = streamSimple(model, context, {
				apiKey: "test-key",
				fetch: fetchImpl,
				maxRetryDelayMs: 20_000,
			});
			const finalMessage = await eventStream.result();
			expect(Date.now() - start).toBeLessThan(5_000);
			expect(getCalls()).toBe(1);
			expect(finalMessage.stopReason).toBe("error");
			expect(finalMessage.errorMessage).toContain("429");
		},
	);
});
