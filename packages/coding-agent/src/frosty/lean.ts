/**
 * Lean Mode (`/lean`) for frosty.omp.
 *
 * Addresses a top community pain point with oh-my-pi: its full batteries-included
 * tool surface can burn 30%+ more prompt/schema tokens per turn and overwhelm
 * mid-sized or local models (e.g. Qwen 35B). `/lean on` trims active tools down
 * to the classic minimalist Pi core while keeping one-command toggling back to
 * full mode (`/lean off`).
 */

import { PERSISTENT_TOOL_NAMES } from "../persistent-mode";

/** Minimalist Pi core toolset. */
export const CORE_LEAN_TOOLS: readonly string[] = ["read", "write", "edit", "bash", "grep", "glob"];

export interface LeanCommandParse {
	action: "on" | "off" | "status";
	include: string[];
	exclude: string[];
}

export interface PersistedLeanSnapshot {
	version: 1;
	enabled: boolean;
	include?: string[];
	exclude?: string[];
}

/** Parse `/lean [on [+tool...] [-tool...] | off | status]`. */
export function parseLeanArgs(raw: string): LeanCommandParse | { error: string } {
	const tokens = raw.trim().split(/\s+/).filter(Boolean);
	if (tokens.length === 0) return { action: "status", include: [], exclude: [] };
	const sub = tokens[0]!.toLowerCase();
	if (sub === "status") return { action: "status", include: [], exclude: [] };
	if (sub === "off" || sub === "full") return { action: "off", include: [], exclude: [] };
	if (sub !== "on" && sub !== "enable") {
		return { error: "Usage: /lean <on [+tool...] [-tool...] | off | status>" };
	}

	const include: string[] = [];
	const exclude: string[] = [];
	for (const tok of tokens.slice(1)) {
		if (tok.startsWith("+") && tok.length > 1) {
			include.push(tok.slice(1));
		} else if (tok.startsWith("-") && tok.length > 1) {
			exclude.push(tok.slice(1));
		} else {
			include.push(tok);
		}
	}
	return { action: "on", include, exclude };
}

/** Compute the active tool list for Lean Mode from all available tools. */
export function computeLeanToolList(
	availableTools: readonly string[],
	options?: {
		include?: readonly string[];
		exclude?: readonly string[];
		keepPersistent?: boolean;
	},
): string[] {
	const availableSet = new Set(availableTools);
	const excludedSet = new Set(options?.exclude ?? []);
	const desired = new Set<string>();

	for (const name of CORE_LEAN_TOOLS) {
		if (availableSet.has(name) && !excludedSet.has(name)) {
			desired.add(name);
		}
	}
	if (options?.keepPersistent) {
		for (const name of PERSISTENT_TOOL_NAMES) {
			if (availableSet.has(name) && !excludedSet.has(name)) {
				desired.add(name);
			}
		}
	}
	for (const name of options?.include ?? []) {
		if (availableSet.has(name) && !excludedSet.has(name)) {
			desired.add(name);
		}
	}

	// Preserve host tool order so prompt prefixes stay deterministic and cache-friendly.
	const ordered = availableTools.filter(name => desired.has(name));
	return ordered.length > 0 ? ordered : [...availableTools];
}

/** Concise TUI status pill when Lean Mode is enabled. */
export function formatLeanStatusLine(enabled: boolean, activeCount: number, fullCount: number): string | undefined {
	if (!enabled) return undefined;
	return fullCount > activeCount ? `lean: ${activeCount}/${fullCount} tools` : `lean: ${activeCount} tools`;
}
