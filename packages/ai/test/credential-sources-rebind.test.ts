import { describe, expect, it } from "bun:test";
import { CredentialSources } from "@oh-my-pi/pi-ai/auth/sources";
import type { CredentialSource, SourcedCredential } from "@oh-my-pi/pi-ai/auth/types";

function makeLogin(key: string, access: string, expires = Date.now() + 3_600_000): SourcedCredential {
	return {
		key,
		credential: {
			access,
			expires,
			email: `${key}@example.com`,
		},
	};
}

describe("CredentialSources re-registration continuity (#23698)", () => {
	it("preserves lent rows across synchronous remove-then-set while the new listing is in flight", async () => {
		const sources = new CredentialSources();
		let changes = 0;
		sources.onChange(() => {
			changes += 1;
		});

		const firstSource: CredentialSource = {
			list: async () => [makeLogin("acct-a", "tok-1")],
			fetch: async () => null,
		};
		sources.set("openai-codex", firstSource);
		await sources.sync();

		expect(sources.active("openai-codex").map(row => row.credential.access)).toEqual(["tok-1"]);
		const changesAfterInit = changes;

		// Simulate subagent startup: synchronous remove() followed immediately by set() with a slow list().
		const release = Promise.withResolvers<SourcedCredential[]>();
		const secondSource: CredentialSource = {
			list: () => release.promise,
			fetch: async () => null,
		};
		sources.remove("openai-codex");
		sources.set("openai-codex", secondSource);

		// Drain microtasks — parked drop must be cancelled and pool must stay non-empty.
		await Promise.resolve();
		await Promise.resolve();
		expect(sources.active("openai-codex").map(row => row.credential.access)).toEqual(["tok-1"]);
		expect(changes).toBe(changesAfterInit);

		// Once the slow listing resolves, rows reconcile in place.
		release.resolve([makeLogin("acct-a", "tok-2", Date.now() + 7_200_000), makeLogin("acct-b", "tok-b")]);
		await sources.sync();
		expect(sources.active("openai-codex").map(row => row.credential.access)).toEqual(["tok-2", "tok-b"]);
		expect(changes).toBe(changesAfterInit + 1);
		sources.close();
	});

	it("still drops lent logins and emits on a standalone remove() without a following set()", async () => {
		const sources = new CredentialSources();
		let changes = 0;
		sources.onChange(() => {
			changes += 1;
		});

		sources.set("openai-codex", {
			list: async () => [makeLogin("acct-a", "tok-1")],
			fetch: async () => null,
		});
		await sources.sync();
		expect(sources.active("openai-codex")).toHaveLength(1);

		const before = changes;
		sources.remove("openai-codex");
		await Promise.resolve();
		expect(sources.active("openai-codex")).toHaveLength(0);
		expect(changes).toBe(before + 1);
		sources.close();
	});

	it("keeps adopted rows when the replacement source's first listing fails", async () => {
		const sources = new CredentialSources();
		sources.set("openai-codex", {
			list: async () => [makeLogin("acct-a", "tok-1")],
			fetch: async () => null,
		});
		await sources.sync();

		sources.remove("openai-codex");
		sources.set("openai-codex", {
			list: async () => {
				throw new Error("transient cli failure");
			},
			fetch: async () => null,
		});
		await sources.sync();
		expect(sources.active("openai-codex").map(row => row.credential.access)).toEqual(["tok-1"]);
		sources.close();
	});
});
