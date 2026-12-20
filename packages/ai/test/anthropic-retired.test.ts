import { afterEach, describe, expect, test, vi } from "bun:test";
import { complete } from "@oh-my-pi/pi-ai";
import { getEnvApiKey, listProvidersWithEnvKey } from "@oh-my-pi/pi-ai/env-api-key";
import * as AIError from "@oh-my-pi/pi-ai/error";
import {
	getOAuthProviders,
	providerPauseReason,
	refreshOAuthToken,
	setUnpausedProviders,
} from "@oh-my-pi/pi-ai/registry/oauth";
import { defaultRankingStrategy, defaultUsageProvider } from "@oh-my-pi/pi-ai/usage/registry";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { diskAuthFixture } from "./helpers/uai1";

describe("retired direct Anthropic provider in pi-ai", () => {
	const fixture = diskAuthFixture();
	afterEach(() => {
		setUnpausedProviders([]);
		vi.restoreAllMocks();
	});

	test("is absent from built-in OAuth logins, usage providers, and ranking strategies", () => {
		const oauthIds = getOAuthProviders().map(provider => provider.id);
		expect(oauthIds).not.toContain("anthropic");
		expect(oauthIds).not.toContain("anthropic-long-lived");
		expect(defaultUsageProvider("anthropic")).toBeUndefined();
		expect(defaultRankingStrategy("anthropic")).toBeUndefined();
		expect(providerPauseReason("anthropic")).toContain("retired");
	});

	test("ignores ANTHROPIC_API_KEY and ANTHROPIC_OAUTH_TOKEN env auto-auth", () => {
		const prevApiKey = Bun.env.ANTHROPIC_API_KEY;
		const prevOAuth = Bun.env.ANTHROPIC_OAUTH_TOKEN;
		Bun.env.ANTHROPIC_API_KEY = "sk-ant-api03-test";
		Bun.env.ANTHROPIC_OAUTH_TOKEN = "sk-ant-oat01-test";
		try {
			expect(listProvidersWithEnvKey()).not.toContain("anthropic");
			expect(getEnvApiKey("anthropic")).toBeUndefined();
		} finally {
			if (prevApiKey === undefined) delete Bun.env.ANTHROPIC_API_KEY;
			else Bun.env.ANTHROPIC_API_KEY = prevApiKey;
			if (prevOAuth === undefined) delete Bun.env.ANTHROPIC_OAUTH_TOKEN;
			else Bun.env.ANTHROPIC_OAUTH_TOKEN = prevOAuth;
		}
	});

	test("blocks stored credentials, runtime keys, unpause overrides, login, refresh, usage, and requests", async () => {
		fixture.auth.credentials.set("anthropic", [{ type: "api_key", key: "sk-stored-ant" }]);
		fixture.auth.keys.setRuntime("anthropic", "sk-runtime-ant");
		setUnpausedProviders(["anthropic"]);
		await fixture.auth.credentials.reload();

		expect(fixture.auth.keys.source("anthropic")).toBeUndefined();
		expect(await fixture.auth.keys.get("anthropic")).toBeUndefined();
		expect(fixture.auth.credentials.list("anthropic")).toEqual([]);
		await expect(fixture.auth.keys.getWithCredential("anthropic")).rejects.toBeInstanceOf(
			AIError.ProviderDisabledError,
		);
		await expect(
			refreshOAuthToken("anthropic", { access: "old", refresh: "old-refresh", expires: 0 }),
		).rejects.toBeInstanceOf(AIError.ProviderDisabledError);

		const syntheticAnthropicModel = buildModel({
			id: "claude-sonnet-4-6",
			name: "Claude Sonnet 4.6",
			api: "anthropic-messages",
			provider: "anthropic",
			baseUrl: "https://api.anthropic.com",
			reasoning: true,
			input: ["text"],
			cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
			contextWindow: 200_000,
			maxTokens: 64_000,
		});
		const outcome = await complete(syntheticAnthropicModel, { messages: [] }, { apiKey: "sk-direct" }).then(
			message => message.errorMessage,
			(error: unknown) => (error instanceof Error ? error.message : String(error)),
		);
		expect(outcome).toContain("retired");
	});

	test("keeps non-Anthropic anthropic-messages providers enabled", async () => {
		const zaiModel = getBundledModel("zai", "glm-5.3");
		expect(zaiModel.api).toBe("anthropic-messages");
		expect(providerPauseReason("zai")).toBeUndefined();
		fixture.auth.keys.setRuntime("zai", "sk-zai-test");
		expect(await fixture.auth.keys.get("zai")).toBe("sk-zai-test");
	});
});
