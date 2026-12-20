/**
 * Brave Web Search Provider
 *
 * Calls Brave's web search REST API and maps results into the unified
 * SearchResponse shape used by the web search tool.
 */
import { type ApiKey, type AuthStorage, type FetchImpl, getEnvApiKey, withAuth } from "@oh-my-pi/pi-ai";
import type { SearchResponse, SearchSource } from "../types";
import { SearchProviderError } from "../../../web/search/types";
import type { QuerySyntax, StructuredQuery } from "../query";
import { formatQuery, GOOGLE_QUERY_SYNTAX, parseSearchQuery, scopeConstraints } from "../query";
import { clampNumResults, dateToAgeSeconds } from "../utils";
import type { SearchParams } from "./base";
import { SearchProvider } from "./base";
import { classifyProviderHttpError, readLimitedText, siteHosts, withHardTimeout } from "./utils";

const BRAVE_SEARCH_URL = "https://api.search.brave.com/res/v1/web/search";
const DEFAULT_NUM_RESULTS = 10;
const MAX_NUM_RESULTS = 20;
const MAX_QUERY_CHARACTERS = 500;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_ERROR_BYTES = 8 * 1024;

const RECENCY_MAP: Record<"day" | "week" | "month" | "year", "pd" | "pw" | "pm" | "py"> = {
	day: "pd",
	week: "pw",
	month: "pm",
	year: "py",
};

/**
 * Brave parses the classic operator set inline (site:, quotes, -, OR…) but
 * date bounds map onto the native `freshness` param, so `before:`/`after:`
 * tokens are stripped from the rebuilt query string. Brave's `site:` operator
 * supports domains and subdomains only; path-scoped `site:host/path` values are
 * reduced to bare hosts for the request and enforced locally.
 */
const BRAVE_QUERY_SYNTAX: QuerySyntax = { ...GOOGLE_QUERY_SYNTAX, dateRange: false };

function hasPathScopedSite(parsed: StructuredQuery): boolean {
	return parsed.sites.some(site => site.includes("/")) || parsed.excludedSites.some(site => site.includes("/"));
}

/**
 * Format a query for Brave's `q` parameter.
 *
 * Brave returns zero results when `site:` carries a path segment, so positive
 * path-scoped `site:` directives are reduced to their bare hostnames (promoting
 * path tails into keywords only when no free-text terms exist) and path-scoped
 * `-site:` exclusions are omitted from the query string so they do not exclude
 * the whole domain. Local scope ranking and the central constraint filter
 * enforce the full path constraints on the returned URLs.
 */
export function buildBraveQuery(rawQuery: string, parsedQuery?: StructuredQuery): string {
	const parsed = parsedQuery ?? parseSearchQuery(rawQuery);
	if (!parsed.hasDirectives) return rawQuery;
	if (!hasPathScopedSite(parsed)) return formatQuery(parsed, BRAVE_QUERY_SYNTAX);
	const pathTerms =
		parsed.terms.length === 0
			? parsed.sites
					.map(site => {
						const slash = site.indexOf("/");
						return slash === -1 ? "" : site.slice(slash + 1).trim();
					})
					.filter(Boolean)
					.map(text => ({ text }))
			: [];
	const downgraded: StructuredQuery = {
		...parsed,
		sites: siteHosts(parsed.sites),
		excludedSites: parsed.excludedSites.filter(site => !site.includes("/")),
		terms: [...parsed.terms, ...pathTerms],
	};
	return formatQuery(downgraded, BRAVE_QUERY_SYNTAX);
}

/**
 * Freshness param: explicit `after:`/`before:` bounds win over the
 * recency-derived period, rendered as Brave's absolute range
 * `YYYY-MM-DDtoYYYY-MM-DD` with sensible open ends.
 */
function braveFreshness(parsed: StructuredQuery, recency?: keyof typeof RECENCY_MAP): string | undefined {
	if (parsed.after || parsed.before) {
		const start = parsed.after ?? "1970-01-01";
		const end = parsed.before ?? new Date().toISOString().slice(0, 10);
		return `${start}to${end}`;
	}
	return recency ? RECENCY_MAP[recency] : undefined;
}

export interface BraveSearchParams {
	query: string;
	num_results?: number;
	recency?: "day" | "week" | "month" | "year";
	parsedQuery?: StructuredQuery;
	/** Two-letter market code, or `ALL`. */
	country?: string;
	/** Brave search language code, such as `en` or `zh-hans`. */
	search_lang?: string;
	safesearch?: "off" | "moderate" | "strict";
	authStorage: AuthStorage;
	sessionId?: string;
	signal?: AbortSignal;
	timeoutMs?: number;
	fetch?: FetchImpl;
}

interface BraveSearchResponse {
	web?: unknown;
}

function normalizeText(value: unknown, maxLength: number): string | undefined {
	if (typeof value !== "string") return undefined;
	const text = value
		.replace(/<[^>]*>/g, " ")
		.replace(/\s+/g, " ")
		.trim();
	if (!text) return undefined;
	return text.length <= maxLength ? text : `${text.slice(0, maxLength - 1)}…`;
}

function normalizeUrl(value: unknown): string | undefined {
	if (typeof value !== "string" || value.length > 2048) return undefined;
	try {
		const url = new URL(value);
		if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
		return url.toString();
	} catch {
		return undefined;
	}
}

function webResults(response: BraveSearchResponse): readonly unknown[] {
	if (typeof response.web !== "object" || response.web === null || !("results" in response.web)) return [];
	return Array.isArray(response.web.results) ? response.web.results : [];
}

function buildSnippet(result: object): string | undefined {
	const snippets = new Set<string>();
	const description = normalizeText("description" in result ? result.description : undefined, 8_000);
	if (description) snippets.add(description);

	const extras = "extra_snippets" in result ? result.extra_snippets : undefined;
	if (Array.isArray(extras)) {
		for (const value of extras) {
			const snippet = normalizeText(value, 8_000);
			if (snippet) snippets.add(snippet);
		}
	}

	const combined = [...snippets].join("\n");
	return combined ? (combined.length <= 8_000 ? combined : `${combined.slice(0, 7_999)}…`) : undefined;
}

async function callBraveSearch(
	apiKey: string,
	params: BraveSearchParams,
	parsed: StructuredQuery,
): Promise<{ response: BraveSearchResponse; requestId?: string }> {
	const numResults = Math.floor(clampNumResults(params.num_results, DEFAULT_NUM_RESULTS, MAX_NUM_RESULTS));
	const query = buildBraveQuery(params.query, parsed);
	if (query.length > MAX_QUERY_CHARACTERS) {
		throw new SearchProviderError(
			"brave",
			`Brave search queries cannot exceed ${MAX_QUERY_CHARACTERS} characters`,
			400,
		);
	}
	// Request Brave's single-call max when path-scoped `site:` / `-site:` rules
	// must be enforced locally, so in-path results survive before truncation.
	const fetchCount = hasPathScopedSite(parsed) ? MAX_NUM_RESULTS : numResults;
	const url = new URL(BRAVE_SEARCH_URL);
	url.searchParams.set("q", query);
	url.searchParams.set("count", String(fetchCount));
	url.searchParams.set("extra_snippets", "true");
	url.searchParams.set("text_decorations", "false");
	url.searchParams.set("safesearch", params.safesearch ?? "moderate");
	if (params.country) url.searchParams.set("country", params.country.toUpperCase());
	if (params.search_lang) url.searchParams.set("search_lang", params.search_lang);
	const freshness = braveFreshness(parsed, params.recency);
	if (freshness) url.searchParams.set("freshness", freshness);

	const fetchImpl = params.fetch ?? fetch;
	const response = await fetchImpl(url, {
		headers: {
			Accept: "application/json",
			"X-Subscription-Token": apiKey,
		},
		signal: withHardTimeout(params.signal, params.timeoutMs),
	});

	if (!response.ok) {
		const errorText = await readLimitedText(response, "brave", MAX_ERROR_BYTES, true);
		const classified = classifyProviderHttpError("brave", response.status, errorText);
		if (classified) throw classified;
		throw new SearchProviderError("brave", `Brave API error (${response.status}): ${errorText}`, response.status);
	}

	const raw = await readLimitedText(response, "brave", MAX_RESPONSE_BYTES);
	let data: BraveSearchResponse;
	try {
		data = JSON.parse(raw) as BraveSearchResponse;
	} catch {
		throw new SearchProviderError("brave", "Brave API returned invalid JSON", 500);
	}
	const requestId = response.headers.get("x-request-id") ?? response.headers.get("request-id") ?? undefined;
	return { response: data, requestId };
}

/** Execute Brave web search. */
export async function searchBrave(params: BraveSearchParams): Promise<SearchResponse> {
	const numResults = Math.floor(clampNumResults(params.num_results, DEFAULT_NUM_RESULTS, MAX_NUM_RESULTS));
	const parsed = params.parsedQuery ?? parseSearchQuery(params.query);
	const keyOrResolver: ApiKey = params.authStorage.keys.resolver("brave", {
		sessionId: params.sessionId,
	});
	const { response, requestId } = await withAuth(keyOrResolver, key => callBraveSearch(key, params, parsed), {
		signal: params.signal,
		missingKeyMessage: 'Brave credentials not found. Set BRAVE_API_KEY or configure an API key for provider "brave".',
	});
	const sources: SearchSource[] = [];

	for (const result of webResults(response)) {
		if (typeof result !== "object" || result === null) continue;
		const url = normalizeUrl("url" in result ? result.url : undefined);
		if (!url) continue;
		const publishedDate = normalizeText("age" in result ? result.age : undefined, 100);
		sources.push({
			title: normalizeText("title" in result ? result.title : undefined, 300) ?? url,
			url,
			snippet: buildSnippet(result),
			publishedDate,
			ageSeconds: dateToAgeSeconds(publishedDate),
		});
	}

	// Keep results matching path-scoped `site:` / `-site:` and other scope
	// directives ahead of the result-count cut; the central constraint filter
	// discards any remaining off-scope results.
	const scope = scopeConstraints(parsed);
	const ranked = scope
		? [...sources.filter(scope.matches), ...sources.filter(source => !scope.matches(source))]
		: sources;

	return {
		provider: "brave",
		sources: ranked.slice(0, numResults),
		requestId,
		authMode: "api_key",
	};
}

/** Search provider for Brave web search. */
export class BraveProvider extends SearchProvider {
	readonly id = "brave";
	readonly label = "Brave";

	isAvailable(authStorage: AuthStorage): boolean {
		return authStorage.keys.source("brave") !== undefined || !!getEnvApiKey("brave");
	}

	search(params: SearchParams): Promise<SearchResponse> {
		return searchBrave({
			query: params.query,
			num_results: params.numSearchResults ?? params.limit,
			recency: params.recency,
			parsedQuery: params.parsedQuery,
			authStorage: params.authStorage,
			sessionId: params.sessionId,
			signal: params.signal,
			timeoutMs: params.timeoutMs,
			fetch: params.fetch,
		});
	}
}
