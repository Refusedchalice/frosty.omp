import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { PersistentConfig } from "./types";

export const PLUGIN_NAME = "omp-persistent-mode";

export const DEFAULT_CONFIG: Readonly<PersistentConfig> = Object.freeze({
	defaultMaxRounds: 50,
	defaultMaxMinutes: 120,
	maxConsecutiveErrors: 3,
	maxParallelAgents: 4,
});

function readJsonFile(filePath: string): Record<string, unknown> | undefined {
	try {
		const raw = fs.readFileSync(filePath, "utf8");
		const parsed: unknown = JSON.parse(raw);
		return parsed && typeof parsed === "object" && !Array.isArray(parsed)
			? (parsed as Record<string, unknown>)
			: undefined;
	} catch {
		return undefined;
	}
}

function resolveUserPluginsLockfile(home: string, env: NodeJS.ProcessEnv): string {
	const xdgDataHome = env.XDG_DATA_HOME?.trim();
	if (xdgDataHome) {
		const xdgLock = path.join(xdgDataHome, "omp", "plugins", "omp-plugins.lock.json");
		if (fs.existsSync(xdgLock)) return xdgLock;
	}
	return path.join(home, ".omp", "plugins", "omp-plugins.lock.json");
}

function readSettingsFromObject(
	root: Record<string, unknown> | undefined,
	pluginName: string,
): Record<string, unknown> {
	if (!root) return {};
	const settings = root.settings;
	if (!settings || typeof settings !== "object" || Array.isArray(settings)) return {};
	const entry = (settings as Record<string, unknown>)[pluginName];
	if (!entry || typeof entry !== "object" || Array.isArray(entry)) return {};
	return entry as Record<string, unknown>;
}

function parsePositiveInt(value: unknown, fallback: number): number {
	const num = typeof value === "string" && value.trim() !== "" ? Number(value) : value;
	if (typeof num === "number" && Number.isSafeInteger(num) && num >= 1) return num;
	return fallback;
}

function parsePositiveNumber(value: unknown, fallback: number): number {
	const num = typeof value === "string" && value.trim() !== "" ? Number(value) : value;
	if (typeof num === "number" && Number.isFinite(num) && num > 0 && Number.isFinite(num * 60_000)) {
		return num;
	}
	return fallback;
}

/**
 * Load plugin configuration from:
 * 1. Built-in defaults
 * 2. User plugin lockfile (~/.omp/plugins/omp-plugins.lock.json)
 * 3. Project overrides (<cwd>/.omp/plugin-overrides.json, fallback .pi/plugin-overrides.json)
 * 4. Environment variables (OMP_PERSISTENT_MAX_ROUNDS, OMP_PERSISTENT_MAX_MINUTES,
 *    OMP_PERSISTENT_MAX_CONSECUTIVE_ERRORS, OMP_PERSISTENT_MAX_PARALLEL_AGENTS)
 */
export function loadPersistentConfig(options?: {
	cwd?: string;
	home?: string;
	env?: NodeJS.ProcessEnv;
	pluginName?: string;
}): PersistentConfig {
	const cwd = options?.cwd ?? process.cwd();
	const home = options?.home ?? os.homedir();
	const env = options?.env ?? process.env;
	const pluginName = options?.pluginName ?? PLUGIN_NAME;

	const lockPath = resolveUserPluginsLockfile(home, env);
	const userSettings = readSettingsFromObject(readJsonFile(lockPath), pluginName);

	let projectSettings: Record<string, unknown> = {};
	for (const rel of [path.join(".omp", "plugin-overrides.json"), path.join(".pi", "plugin-overrides.json")]) {
		const candidate = readJsonFile(path.join(cwd, rel));
		if (candidate) {
			projectSettings = readSettingsFromObject(candidate, pluginName);
			break;
		}
	}

	const merged: Record<string, unknown> = {
		...userSettings,
		...projectSettings,
	};

	if (env.OMP_PERSISTENT_MAX_ROUNDS !== undefined) merged.defaultMaxRounds = env.OMP_PERSISTENT_MAX_ROUNDS;
	if (env.OMP_PERSISTENT_MAX_MINUTES !== undefined) merged.defaultMaxMinutes = env.OMP_PERSISTENT_MAX_MINUTES;
	if (env.OMP_PERSISTENT_MAX_CONSECUTIVE_ERRORS !== undefined) {
		merged.maxConsecutiveErrors = env.OMP_PERSISTENT_MAX_CONSECUTIVE_ERRORS;
	}
	if (env.OMP_PERSISTENT_MAX_PARALLEL_AGENTS !== undefined) {
		merged.maxParallelAgents = env.OMP_PERSISTENT_MAX_PARALLEL_AGENTS;
	}
	if (env.OMP_PERSISTENT_TEAM_MODEL !== undefined) {
		merged.teamModel = env.OMP_PERSISTENT_TEAM_MODEL;
	}

	const teamModel = typeof merged.teamModel === "string" && merged.teamModel.trim() ? merged.teamModel.trim() : undefined;

	return {
		defaultMaxRounds: parsePositiveInt(merged.defaultMaxRounds, DEFAULT_CONFIG.defaultMaxRounds),
		defaultMaxMinutes: parsePositiveNumber(merged.defaultMaxMinutes, DEFAULT_CONFIG.defaultMaxMinutes),
		maxConsecutiveErrors: parsePositiveInt(merged.maxConsecutiveErrors, DEFAULT_CONFIG.maxConsecutiveErrors),
		maxParallelAgents: parsePositiveInt(merged.maxParallelAgents, DEFAULT_CONFIG.maxParallelAgents),
		...(teamModel ? { teamModel } : {}),
	};
}
