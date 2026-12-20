import { afterEach, describe, expect, test } from "bun:test";
import { getExtraHelpText } from "@oh-my-pi/pi-coding-agent/cli/help-extra";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { normalizeResetProvider } from "@oh-my-pi/pi-coding-agent/slash-commands/helpers/reset-usage";
import { AnthropicProvider } from "@oh-my-pi/pi-coding-agent/web/search/providers/anthropic";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";

describe("direct Anthropic provider retirement in coding-agent", () => {
	const storages: Array<{ close(): void }> = [];

	afterEach(() => {
		for (const storage of storages.splice(0)) storage.close();
	});

	test("ModelRegistry hides direct anthropic completely while keeping gateways and Messages providers", () => {
		const authStorage = createInMemoryAuthStorage();
		storages.push(authStorage);
		authStorage.keys.setRuntime("anthropic", "sk-ant-runtime");
		authStorage.keys.setRuntime("zai", "sk-zai-runtime");
		const registry = new ModelRegistry(authStorage, undefined, { ignoreLocalModelConfig: true });

		expect(registry.hasProvider("anthropic")).toBe(false);
		expect(registry.find("anthropic", "claude-sonnet-4-6")).toBeUndefined();
		expect(registry.find("anthropic", "claude-opus-5-5")).toBeUndefined();
		expect(registry.getAll().some(model => model.provider === "anthropic")).toBe(false);
		expect(registry.getAvailable().some(model => model.provider === "anthropic")).toBe(false);

		expect(registry.hasProvider("zai")).toBe(true);
		expect(registry.find("zai", "glm-5.3")?.api).toBe("anthropic-messages");
		expect(registry.hasProvider("openrouter")).toBe(true);
		expect(registry.hasProvider("google-vertex")).toBe(true);
		expect(registry.hasProvider("amazon-bedrock")).toBe(true);
	});

	test("direct Anthropic web search and reset helpers are disabled", () => {
		const authStorage = createInMemoryAuthStorage();
		storages.push(authStorage);
		const prev = Bun.env.ANTHROPIC_SEARCH_API_KEY;
		Bun.env.ANTHROPIC_SEARCH_API_KEY = "sk-search-test";
		try {
			const provider = new AnthropicProvider();
			expect(provider.isAvailable(authStorage)).toBe(false);
		} finally {
			if (prev === undefined) delete Bun.env.ANTHROPIC_SEARCH_API_KEY;
			else Bun.env.ANTHROPIC_SEARCH_API_KEY = prev;
		}
		expect(normalizeResetProvider("anthropic")).toBeUndefined();
		expect(normalizeResetProvider("claude")).toBeUndefined();
		expect(normalizeResetProvider("openai-codex")).toBe("openai-codex");
		expect(normalizeResetProvider("stencil")).toBe("stencil");
	});

	test("CLI extra help text omits retired direct Anthropic env vars", () => {
		const help = getExtraHelpText();
		expect(help).not.toContain("ANTHROPIC_API_KEY");
		expect(help).not.toContain("ANTHROPIC_OAUTH_TOKEN");
		expect(help).not.toContain("ANTHROPIC_SEARCH_API_KEY");
		expect(help).toContain("OPENAI_API_KEY");
		expect(help).toContain("GEMINI_API_KEY");
	});
});
