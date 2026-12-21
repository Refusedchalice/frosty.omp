import { describe, expect, it } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import type { Model } from "@oh-my-pi/pi-ai/types";
import { capturePayload, userContext } from "./helpers/tai8";

function mistralModel(
	id: string,
	provider = "mistral",
	baseUrl = "https://api.mistral.ai/v1",
): Model<"openai-completions"> {
	return buildModel({
		id,
		name: id,
		api: "openai-completions",
		provider,
		baseUrl,
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 256_000,
		maxTokens: 32_768,
	});
}

describe("Mistral 5 sampling compatibility (#23711)", () => {
	it.each(["mistral-5-0-nano", "mistral-5-0-flash"])(
		"omits temperature while keeping reasoning_effort on side requests for native %s",
		async id => {
			const model = mistralModel(id);
			const payload = await capturePayload(model, userContext("classify this turn"), {
				temperature: 0,
				topP: 0.9,
				reasoning: Effort.Low,
			});

			expect(payload.temperature).toBeUndefined();
			expect(payload.top_p).toBe(0.9);
			expect(payload.reasoning_effort).toBe("low");
		},
	);

	it("omits temperature on OpenRouter and bundled gateway Mistral 5 models while keeping reasoning_effort", async () => {
		const openrouterNano = mistralModel("mistralai/mistral-5-0-nano", "openrouter", "https://openrouter.ai/api/v1");
		const kiloFlash = getBundledModel<"openai-completions">("kilo", "mistralai/mistral-5-flash");
		const commandcodeNano = getBundledModel<"openai-completions">("commandcode", "mistral/mistral-5-nano");

		for (const model of [openrouterNano, kiloFlash, commandcodeNano]) {
			expect(model.compat.samplingParameters).toEqual(["top_p"]);
			const payload = await capturePayload(model, userContext("title this session"), {
				temperature: 0,
				reasoning: Effort.Low,
			});
			expect(payload.temperature).toBeUndefined();
			const reasoningField =
				payload.reasoning_effort ??
				(typeof payload.reasoning === "object" && payload.reasoning !== null
					? (payload.reasoning as { effort?: string }).effort
					: undefined);
			if (model.reasoning) expect(reasoningField).toBe("low");
		}
	});

	it.each(["mistral-large-4", "mistral-large-latest", "devstral-medium-latest"])(
		"still sends temperature: 0 on non-Mistral-5 model %s",
		async id => {
			const model = getBundledModel<"openai-completions">("mistral", id);
			const payload = await capturePayload(model, userContext("classify this turn"), {
				temperature: 0,
				reasoning: model.reasoning ? Effort.Low : undefined,
			});

			expect(payload.temperature).toBe(0);
		},
	);
});
