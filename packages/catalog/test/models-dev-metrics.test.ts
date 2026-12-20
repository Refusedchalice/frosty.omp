import { expect, test } from "bun:test";
import {
	MODELS_DEV_PROVIDER_DESCRIPTORS,
	mapModelsDevToModels,
} from "@oh-my-pi/pi-catalog/provider-models/openai-compat";

test("models.dev metrics survive catalog mapping", () => {
	const payload = { openai: { models: { "gpt-metrics-test": { tool_call: true, int: 63.1, tps: 56.6 } } } };
	const model = mapModelsDevToModels(payload, MODELS_DEV_PROVIDER_DESCRIPTORS).find(m => m.id === "gpt-metrics-test");
	expect(model).toMatchObject({ provider: "openai", int: 63.1, tps: 56.6 });
});
