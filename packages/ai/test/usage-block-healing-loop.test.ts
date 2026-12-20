import { afterEach, describe, expect, it, spyOn } from "bun:test";
import {
	BlockStoreHealth,
	CredentialBlocks,
	MAX_CONSECUTIVE_USAGE_HEALS,
	providerTypeKey,
} from "@oh-my-pi/pi-ai/auth/blocks";
import type { CredentialPool } from "@oh-my-pi/pi-ai/auth/pool";
import { USAGE_REPORT_TTL_MS } from "@oh-my-pi/pi-ai/auth/sqlite-credential-store";
import type { AuthCredentialStore } from "@oh-my-pi/pi-ai/auth/store";
import type { UsageCache } from "@oh-my-pi/pi-ai/auth/usage-cache";
import type { CredentialRankingStrategy, UsageReport } from "@oh-my-pi/pi-ai/usage";
import { logger } from "@oh-my-pi/pi-utils";

const PROVIDER = "openai-codex";
const PROVIDER_KEY = providerTypeKey(PROVIDER, "oauth");
const CRED_ID = 42;
const HOUR_MS = 60 * 60_000;

function makeReport(fetchedAt: number, scopes: readonly string[] = ["chat", "spark"]): UsageReport {
	return {
		provider: PROVIDER,
		fetchedAt,
		limits: scopes.map(scope => ({
			id: scope,
			label: scope,
			scope: { provider: PROVIDER, tier: scope },
			amount: { used: 10, limit: 100, remaining: 90, unit: "percent" },
			window: { id: "5h", label: "5h", resetsAt: fetchedAt + HOUR_MS },
			status: "ok",
		})),
	};
}

const strategy: CredentialRankingStrategy = {
	findWindowLimits: () => ({}),
	windowDefaults: { primaryMs: 5 * HOUR_MS, secondaryMs: 7 * 24 * HOUR_MS },
	blockScope: ctx => (ctx?.modelId?.includes("spark") ? "spark" : "chat"),
	healableBlockScopes: report =>
		report.limits.map(limit => ({
			blockScope: limit.id,
			limits: [limit],
			healthy: limit.status === "ok",
		})),
};

function createHarness() {
	const persisted = new Map<string, { until: number; reconcileAfter: number }>();
	const keyOf = (credentialId: number, providerKey: string, blockScope: string) =>
		`${credentialId}\0${providerKey}\0${blockScope}`;

	const store = {
		getCredentialBlock: (credentialId: number, providerKey: string, blockScope: string) => {
			const row = persisted.get(keyOf(credentialId, providerKey, blockScope));
			return row && row.until > Date.now() ? row.until : undefined;
		},
		getCredentialBlockScopes: (credentialId: number, providerKey: string) => {
			const out = new Map<string, number>();
			const prefix = `${credentialId}\0${providerKey}\0`;
			const now = Date.now();
			for (const [k, row] of persisted) {
				if (k.startsWith(prefix) && row.until > now) out.set(k.slice(prefix.length), row.until);
			}
			return out;
		},
		getCredentialBlockReconcileAfter: (credentialId: number, providerKey: string, blockScope: string) => {
			const row = persisted.get(keyOf(credentialId, providerKey, blockScope));
			return row && row.until > Date.now() ? row.reconcileAfter : undefined;
		},
		upsertCredentialBlock: (block: {
			credentialId: number;
			providerKey: string;
			blockScope: string;
			blockedUntilMs: number;
		}) => {
			const now = Date.now();
			persisted.set(keyOf(block.credentialId, block.providerKey, block.blockScope), {
				until: block.blockedUntilMs,
				reconcileAfter: Math.min(block.blockedUntilMs, now + USAGE_REPORT_TTL_MS),
			});
		},
		deleteCredentialBlock: (credentialId: number, providerKey: string, blockScope: string) => {
			persisted.delete(keyOf(credentialId, providerKey, blockScope));
		},
		deleteCredentialBlocks: (credentialId: number) => {
			const prefix = `${credentialId}\0`;
			for (const k of persisted.keys()) {
				if (k.startsWith(prefix)) persisted.delete(k);
			}
		},
	} as unknown as AuthCredentialStore;

	const entry = {
		id: CRED_ID,
		credential: {
			type: "oauth" as const,
			access: "access-1",
			refresh: "refresh-1",
			expires: Date.now() + 24 * HOUR_MS,
			accountId: "acct-1",
		},
	};
	const pool = {
		entries: (provider: string) => (provider === PROVIDER ? [entry] : []),
		bump: () => {},
	} as unknown as CredentialPool;

	const health = new BlockStoreHealth("memory-test");
	const usageCache = {
		invalidate: () => {},
		invalidateProviderKey: () => {},
	} as unknown as UsageCache;
	const blocks = new CredentialBlocks({
		store,
		pool,
		health,
		usageCache,
		strategies: provider => (provider === PROVIDER ? strategy : undefined),
	});
	return { blocks, persisted };
}

describe("usage-report block healing loop breaker (#11767)", () => {
	let nowSpy: ReturnType<typeof spyOn> | undefined;
	let warnSpy: ReturnType<typeof spyOn> | undefined;

	afterEach(() => {
		nowSpy?.mockRestore();
		warnSpy?.mockRestore();
		nowSpy = undefined;
		warnSpy = undefined;
	});

	it("suppresses healing after repeated heal-and-reblock cycles until the block expires naturally", () => {
		let now = 1_700_000_000_000;
		nowSpy = spyOn(Date, "now").mockImplementation(() => now);
		warnSpy = spyOn(logger, "warn").mockImplementation(() => {});

		const { blocks } = createHarness();
		const deadline = now + 2 * HOUR_MS;

		// Allow up to MAX_CONSECUTIVE_USAGE_HEALS heal cycles before tripping the breaker.
		for (let cycle = 0; cycle < MAX_CONSECUTIVE_USAGE_HEALS; cycle++) {
			blocks.mark(PROVIDER, PROVIDER_KEY, 0, deadline, "chat", true);
			expect(blocks.isBlocked(PROVIDER, PROVIDER_KEY, 0, "chat")).toBe(true);
			expect(blocks.canHeal(PROVIDER, PROVIDER_KEY, 0, "chat")).toBe(true);

			// Advance past the per-block probe cooldown so a fresh healthy report may reconcile it.
			now += USAGE_REPORT_TTL_MS + 1_000;
			blocks.reconcile(PROVIDER, CRED_ID, makeReport(now));
			expect(blocks.isBlocked(PROVIDER, PROVIDER_KEY, 0, "chat")).toBe(false);
		}

		// Re-block a third time within the same window: circuit breaker must now engage.
		blocks.mark(PROVIDER, PROVIDER_KEY, 0, deadline, "chat", true);
		expect(blocks.isBlocked(PROVIDER, PROVIDER_KEY, 0, "chat")).toBe(true);
		expect(blocks.canHeal(PROVIDER, PROVIDER_KEY, 0, "chat")).toBe(false);

		// Even after probe cooldown elapses and fresh healthy reports arrive, the block stays enforced.
		now += USAGE_REPORT_TTL_MS + 1_000;
		blocks.reconcile(PROVIDER, CRED_ID, makeReport(now));
		expect(blocks.isBlocked(PROVIDER, PROVIDER_KEY, 0, "chat")).toBe(true);
		expect(warnSpy).toHaveBeenCalledTimes(1);

		// Repeated reconciliations against the same suppressed deadline do not spam warnings.
		now += USAGE_REPORT_TTL_MS + 1_000;
		blocks.reconcile(PROVIDER, CRED_ID, makeReport(now));
		expect(blocks.isBlocked(PROVIDER, PROVIDER_KEY, 0, "chat")).toBe(true);
		expect(warnSpy).toHaveBeenCalledTimes(1);

		// An unrelated scope ("spark") on the same credential is still healable.
		blocks.mark(PROVIDER, PROVIDER_KEY, 0, deadline, "spark", true);
		expect(blocks.canHeal(PROVIDER, PROVIDER_KEY, 0, "spark")).toBe(true);
		now += USAGE_REPORT_TTL_MS + 1_000;
		blocks.reconcile(PROVIDER, CRED_ID, makeReport(now));
		expect(blocks.isBlocked(PROVIDER, PROVIDER_KEY, 0, "spark")).toBe(false);
		expect(blocks.isBlocked(PROVIDER, PROVIDER_KEY, 0, "chat")).toBe(true);

		// Once the suppressed block expires naturally, healing works again for a future block.
		now = deadline + 1_000;
		expect(blocks.isBlocked(PROVIDER, PROVIDER_KEY, 0, "chat")).toBe(false);
		const nextDeadline = now + 2 * HOUR_MS;
		blocks.mark(PROVIDER, PROVIDER_KEY, 0, nextDeadline, "chat", true);
		expect(blocks.canHeal(PROVIDER, PROVIDER_KEY, 0, "chat")).toBe(true);
		now += USAGE_REPORT_TTL_MS + 1_000;
		blocks.reconcile(PROVIDER, CRED_ID, makeReport(now));
		expect(blocks.isBlocked(PROVIDER, PROVIDER_KEY, 0, "chat")).toBe(false);
	});

	it("resets heal suppression on explicit clearAll and clearForLogin", () => {
		let now = 1_700_100_000_000;
		nowSpy = spyOn(Date, "now").mockImplementation(() => now);
		warnSpy = spyOn(logger, "warn").mockImplementation(() => {});

		const { blocks } = createHarness();
		const deadline = now + 2 * HOUR_MS;

		const tripBreaker = () => {
			for (let cycle = 0; cycle < MAX_CONSECUTIVE_USAGE_HEALS; cycle++) {
				blocks.mark(PROVIDER, PROVIDER_KEY, 0, deadline, "chat", true);
				now += USAGE_REPORT_TTL_MS + 1_000;
				blocks.reconcile(PROVIDER, CRED_ID, makeReport(now));
			}
			blocks.mark(PROVIDER, PROVIDER_KEY, 0, deadline, "chat", true);
			expect(blocks.canHeal(PROVIDER, PROVIDER_KEY, 0, "chat")).toBe(false);
		};

		// Explicit clearAll (e.g. saved quota reset) resets suppression.
		tripBreaker();
		blocks.clearAll(PROVIDER, CRED_ID);
		blocks.mark(PROVIDER, PROVIDER_KEY, 0, deadline, "chat", true);
		expect(blocks.canHeal(PROVIDER, PROVIDER_KEY, 0, "chat")).toBe(true);
		blocks.clearAll(PROVIDER, CRED_ID);

		// Fresh interactive login (clearForLogin) also resets suppression.
		tripBreaker();
		blocks.clearForLogin(PROVIDER, CRED_ID);
		expect(blocks.canHeal(PROVIDER, PROVIDER_KEY, 0, "chat")).toBe(true);
		now += USAGE_REPORT_TTL_MS + 1_000;
		blocks.reconcile(PROVIDER, CRED_ID, makeReport(now));
		expect(blocks.isBlocked(PROVIDER, PROVIDER_KEY, 0, "chat")).toBe(false);
	});
});
