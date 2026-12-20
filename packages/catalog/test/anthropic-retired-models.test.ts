import { expect, test } from "bun:test";
import { getBundledModels, getBundledModelSlice } from "@oh-my-pi/pi-catalog/models";
import { filterModelsDevCatalogRows } from "@oh-my-pi/pi-catalog/provider-models/models-dev-policies";
import type { ModelSpec } from "@oh-my-pi/pi-catalog/types";

function anthropicModel(id: string, provider = "anthropic"): ModelSpec<"anthropic-messages"> {
	return {
		id,
		name: id,
		api: "anthropic-messages",
		provider,
		baseUrl: "https://api.anthropic.com",
		reasoning: false,
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200_000,
		maxTokens: 8_192,
	};
}

test("drops retired Anthropic API snapshots including claude-sonnet-4-5 while keeping active ones and other hosts (#22981)", () => {
	const models = filterModelsDevCatalogRows([
		anthropicModel("claude-3-5-sonnet-20240620"),
		anthropicModel("claude-3-haiku-20240307"),
		anthropicModel("claude-sonnet-4-0"),
		anthropicModel("claude-opus-4-1-20250805"),
		anthropicModel("claude-3-5-sonnet-20241022"),
		anthropicModel("claude-sonnet-4-5"),
		anthropicModel("claude-sonnet-4-5-20250929"),
		anthropicModel("claude-sonnet-4-6"),
		anthropicModel("claude-3-5-sonnet-20240620", "amazon-bedrock"),
	]);

	expect(models.map(model => `${model.provider}/${model.id}`)).toEqual([
		"anthropic/claude-sonnet-4-6",
		"amazon-bedrock/claude-3-5-sonnet-20240620",
	]);

	// Bundled Anthropic catalog excludes retired Sonnet 4.5 rows so `--model sonnet` resolves to an active Sonnet (#22981)
	const bundledIds = getBundledModels("anthropic").map(m => m.id);
	expect(bundledIds).not.toContain("claude-sonnet-4-5");
	expect(bundledIds).not.toContain("claude-sonnet-4-5-20250929");
	expect(bundledIds).toContain("claude-sonnet-4-6");
	expect(getBundledModelSlice("anthropic").map(m => m.id)).not.toContain("claude-sonnet-4-5");
});
