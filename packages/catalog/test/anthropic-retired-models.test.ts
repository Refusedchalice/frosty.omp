import { describe, expect, test } from "bun:test";
import { authPolicyFor, authProviders } from "@oh-my-pi/pi-catalog/compat/auth";
import { isRetiredProvider, retiredProviders } from "@oh-my-pi/pi-catalog/compat/behavior";
import { providerEntry } from "@oh-my-pi/pi-catalog/compat/providers";
import {
	getBundledModel,
	getBundledModels,
	getBundledModelSlice,
	getBundledProviders,
	isGeneratedProvider,
} from "@oh-my-pi/pi-catalog/models";
import { MODELS_DEV_PROVIDER_DESCRIPTORS, PROVIDER_DESCRIPTORS } from "@oh-my-pi/pi-catalog/provider-models";

describe("direct Anthropic provider retirement", () => {
	test("marks anthropic as retired and removes it from bundled providers and models", () => {
		expect(isRetiredProvider("anthropic")).toBe(true);
		expect(retiredProviders()).toContain("anthropic");
		expect(getBundledProviders()).not.toContain("anthropic");
		expect(isGeneratedProvider("anthropic")).toBe(false);
		expect(getBundledModels("anthropic")).toEqual([]);
		expect(getBundledModelSlice("anthropic")).toEqual([]);
		expect(getBundledModel("anthropic", "claude-sonnet-4-6")).toBeUndefined();
		expect(getBundledModel("anthropic", "claude-opus-5-5")).toBeUndefined();
	});

	test("removes anthropic and anthropic-long-lived from auth, catalog entries, and discovery descriptors", () => {
		const authIds = authProviders().map(provider => provider.id);
		expect(authIds).not.toContain("anthropic");
		expect(authIds).not.toContain("anthropic-long-lived");
		expect(authPolicyFor("anthropic")).toBeUndefined();
		expect(authPolicyFor("anthropic-long-lived")).toBeUndefined();
		expect(providerEntry("anthropic")).toBeUndefined();
		expect(PROVIDER_DESCRIPTORS.some(descriptor => descriptor.providerId === "anthropic")).toBe(false);
		expect(MODELS_DEV_PROVIDER_DESCRIPTORS.some(descriptor => descriptor.providerId === "anthropic")).toBe(false);
	});

	test("preserves non-Anthropic anthropic-messages providers and third-party gateways", () => {
		for (const provider of [
			"zai",
			"minimax",
			"minimax-code",
			"opencode-zen",
			"openrouter",
			"amazon-bedrock",
			"google-vertex",
			"gitlab-duo",
		]) {
			expect(isRetiredProvider(provider)).toBe(false);
			expect(getBundledProviders()).toContain(provider);
			expect(getBundledModels(provider).length).toBeGreaterThan(0);
		}
		expect(getBundledModels("zai").some(model => model.api === "anthropic-messages")).toBe(true);
		expect(getBundledModels("minimax").some(model => model.api === "anthropic-messages")).toBe(true);
	});
});
