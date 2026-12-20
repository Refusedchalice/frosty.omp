import { afterEach, describe, expect, it, vi } from "bun:test";
import type { AuthStorage, FetchImpl } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgRetryFallbackChains } from "@oh-my-pi/pi-coding-agent/session/settings";
import { runSearchQuery } from "@oh-my-pi/pi-coding-agent/web/search";
import * as providerModule from "@oh-my-pi/pi-coding-agent/web/search/provider";
import { BraveProvider, buildBraveQuery, searchBrave } from "@oh-my-pi/pi-coding-agent/web/search/providers/brave";
import { createInMemoryAuthStorage } from "../../helpers/agent-session-setup";

const openAuthStorages: AuthStorage[] = [];

function createBraveAuthStorage(): AuthStorage {
	const authStorage = createInMemoryAuthStorage();
	authStorage.keys.setRuntime("brave", "test-brave-key");
	openAuthStorages.push(authStorage);
	return authStorage;
}

afterEach(() => {
	vi.restoreAllMocks();
	resetSettingsForTest();
	for (const authStorage of openAuthStorages.splice(0)) authStorage.close();
});

describe("Brave web search path-scoped site: queries (#22851)", () => {
	it("reduces path-scoped site: operators to bare hostnames for Brave", () => {
		expect(buildBraveQuery("site:huggingface.co/zai-org/GLM-5 GLM-5")).toBe("GLM-5 site:huggingface.co");
		expect(buildBraveQuery("site:huggingface.co GLM-5")).toBe("GLM-5 site:huggingface.co");
		expect(buildBraveQuery("site:huggingface.co/zai-org/GLM-5")).toBe("zai-org/glm-5 site:huggingface.co");
		expect(buildBraveQuery("site:huggingface.co/org-a OR site:huggingface.co/org-b model")).toBe(
			"model site:huggingface.co",
		);
		// Path-scoped `-site:` must not widen into a whole-domain exclusion on Brave;
		// bare-host `-site:` still forwards natively.
		expect(buildBraveQuery("GLM-5 -site:huggingface.co/spaces -site:spam.example")).toBe("GLM-5 -site:spam.example");
	});

	it("sends bare host with expanded count and ranks path-matching results ahead of the cut", async () => {
		const requestedUrls: URL[] = [];
		const mockFetch: FetchImpl = async input => {
			const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
			requestedUrls.push(url);
			return new Response(
				JSON.stringify({
					web: {
						results: [
							{ title: "HF Blog", url: "https://huggingface.co/blog/glm-5", description: "blog post" },
							{ title: "Other Org", url: "https://huggingface.co/other-org/GLM-5", description: "mirror" },
							{
								title: "zai-org/GLM-5",
								url: "https://huggingface.co/zai-org/GLM-5",
								description: "Official model card",
							},
							{
								title: "GLM-5 Files",
								url: "https://huggingface.co/zai-org/GLM-5/tree/main",
								description: "Model weights",
							},
						],
					},
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			);
		};

		const response = await searchBrave({
			query: "site:huggingface.co/zai-org/GLM-5 GLM-5",
			num_results: 2,
			authStorage: createBraveAuthStorage(),
			fetch: mockFetch,
		});

		expect(requestedUrls).toHaveLength(1);
		expect(requestedUrls[0]?.searchParams.get("q")).toBe("GLM-5 site:huggingface.co");
		expect(requestedUrls[0]?.searchParams.get("count")).toBe("20");
		expect(response.sources.map(source => source.url)).toEqual([
			"https://huggingface.co/zai-org/GLM-5",
			"https://huggingface.co/zai-org/GLM-5/tree/main",
		]);
	});

	it("filters off-path results through the central search pipeline and returns an empty non-error result when Brave finds nothing", async () => {
		const authStorage = createBraveAuthStorage();
		const config = await Settings.init({ inMemory: true });
		config.setModelRole("web", "web/brave");
		cfgRetryFallbackChains.set(config, { web: [] });
		const modelRegistry = new ModelRegistry(authStorage, undefined, { settings: config });

		const brave = new BraveProvider();
		let payload: { web: { results: Array<{ title: string; url: string; description: string }> } } = {
			web: {
				results: [
					{ title: "Other model", url: "https://huggingface.co/other-org/GLM-5", description: "other" },
					{ title: "GLM-5", url: "https://huggingface.co/zai-org/GLM-5", description: "model page" },
				],
			},
		};
		const mockFetch: FetchImpl = async () =>
			new Response(JSON.stringify(payload), { status: 200, headers: { "content-type": "application/json" } });
		vi.spyOn(providerModule, "getSearchProvider").mockResolvedValue({
			id: brave.id,
			label: brave.label,
			isAvailable: storage => brave.isAvailable(storage),
			isExplicitlyAvailable: storage => brave.isExplicitlyAvailable(storage),
			isKeyless: () => false,
			search: params => brave.search({ ...params, fetch: mockFetch }),
		});

		const hit = await runSearchQuery(
			{ query: "site:huggingface.co/zai-org/GLM-5 GLM-5" },
			{ authStorage, modelRegistry, settings: config },
		);
		expect(hit.details.error).toBeUndefined();
		expect(hit.details.response.sources.map(source => source.url)).toEqual(["https://huggingface.co/zai-org/GLM-5"]);

		payload = { web: { results: [] } };
		const empty = await runSearchQuery(
			{ query: "xyzzy_unmatched_query_999" },
			{ authStorage, modelRegistry, settings: config },
		);
		expect(empty.details.error).toBeUndefined();
		expect(empty.details.response.sources).toEqual([]);
		expect(empty.content[0]?.text).toBe("No results found from Brave.");
	});
});
