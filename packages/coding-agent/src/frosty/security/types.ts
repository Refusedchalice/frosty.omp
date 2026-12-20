/**
 * Core types, policy helpers, and environment configuration for Frosty Shield —
 * frosty.omp's built-in defensive cybersecurity suite.
 */

export const SHIELD_MODES = ["off", "audit", "standard", "strict"] as const;
export type ShieldMode = (typeof SHIELD_MODES)[number];

export type SecuritySeverity = "critical" | "high" | "medium" | "low";

export type SecurityCategory =
	| "command"
	| "exfiltration"
	| "persistence"
	| "destructive"
	| "path"
	| "workspace"
	| "injection"
	| "unicode"
	| "secret"
	| "egress"
	| "ssrf"
	| "supply-chain"
	| "mcp"
	| "sast"
	| "posture";

export type SecurityAction = "blocked" | "warned" | "sanitized" | "allowed-override";

export interface SecurityFinding {
	/** Stable identifier such as `SHIELD-CMD-001` or `SHIELD-SEC-004`. */
	ruleId: string;
	category: SecurityCategory;
	severity: SecuritySeverity;
	title: string;
	description: string;
	/** Redacted or truncated snippet illustrating what triggered the rule. */
	evidence?: string;
	/** Actionable defensive remediation advice. */
	remediation?: string;
	/** Minimum Shield mode at which this finding blocks execution. */
	blockAt: "standard" | "strict" | "never";
	/** Optional source file path (for static scans and path checks). */
	file?: string;
	/** Optional 1-based line number (for static scans). */
	line?: number;
	/** Optional CWE reference, e.g. `CWE-78`. */
	cwe?: string;
}

export interface ShieldConfig {
	mode: ShieldMode;
	/** Rule IDs explicitly allowed by the operator for this session. */
	allowedRules: string[];
	/** Path prefixes explicitly allowed by the operator. */
	allowedPaths: string[];
	/** Domains explicitly allowed for network egress. */
	allowedDomains: string[];
	/** Domains explicitly blocked for network egress. */
	deniedDomains: string[];
	/** Optional JSONL file path for mirroring the hash-chained audit log. */
	auditLogPath?: string;
	/** One-shot override permitting the next blocked tool call. */
	allowOnce: boolean;
}

export interface PersistedShieldSnapshot {
	mode: ShieldMode;
	allowedRules?: string[];
	allowedPaths?: string[];
	allowedDomains?: string[];
	deniedDomains?: string[];
	auditLogPath?: string;
}

export const SEVERITY_RANK: Record<SecuritySeverity, number> = {
	critical: 4,
	high: 3,
	medium: 2,
	low: 1,
};

export function createDefaultShieldConfig(env: NodeJS.ProcessEnv = process.env): ShieldConfig {
	const rawMode = env.FROSTY_SHIELD?.trim().toLowerCase();
	const mode: ShieldMode =
		rawMode === "off" || rawMode === "audit" || rawMode === "standard" || rawMode === "strict" ? rawMode : "standard";

	const parseList = (raw: string | undefined): string[] =>
		raw
			? raw
					.split(/[,\s]+/)
					.map(item => item.trim())
					.filter(Boolean)
			: [];

	const auditLogPath = env.FROSTY_AUDIT_LOG?.trim() || undefined;

	return {
		mode,
		allowedRules: parseList(env.FROSTY_SHIELD_ALLOW_RULES).map(r => r.toUpperCase()),
		allowedPaths: parseList(env.FROSTY_SHIELD_ALLOW_PATHS),
		allowedDomains: parseList(env.FROSTY_EGRESS_ALLOW).map(d => d.toLowerCase()),
		deniedDomains: parseList(env.FROSTY_EGRESS_DENY).map(d => d.toLowerCase()),
		auditLogPath,
		allowOnce: false,
	};
}

export function serializeShieldConfig(config: ShieldConfig): PersistedShieldSnapshot {
	return {
		mode: config.mode,
		...(config.allowedRules.length > 0 ? { allowedRules: [...config.allowedRules] } : {}),
		...(config.allowedPaths.length > 0 ? { allowedPaths: [...config.allowedPaths] } : {}),
		...(config.allowedDomains.length > 0 ? { allowedDomains: [...config.allowedDomains] } : {}),
		...(config.deniedDomains.length > 0 ? { deniedDomains: [...config.deniedDomains] } : {}),
		...(config.auditLogPath ? { auditLogPath: config.auditLogPath } : {}),
	};
}

export function restoreShieldSnapshot(raw: unknown, fallback: ShieldConfig): ShieldConfig {
	if (!raw || typeof raw !== "object") return { ...fallback };
	const obj = raw as Record<string, unknown>;
	const rawMode = typeof obj.mode === "string" ? obj.mode.trim().toLowerCase() : undefined;
	const mode: ShieldMode =
		rawMode === "off" || rawMode === "audit" || rawMode === "standard" || rawMode === "strict"
			? rawMode
			: fallback.mode;
	const toStringArray = (value: unknown, transform?: (s: string) => string): string[] => {
		if (!Array.isArray(value)) return [];
		const out: string[] = [];
		for (const item of value) {
			if (typeof item !== "string") continue;
			const trimmed = item.trim();
			if (trimmed) out.push(transform ? transform(trimmed) : trimmed);
		}
		return out;
	};
	return {
		mode,
		allowedRules: toStringArray(obj.allowedRules, s => s.toUpperCase()),
		allowedPaths: toStringArray(obj.allowedPaths),
		allowedDomains: toStringArray(obj.allowedDomains, s => s.toLowerCase()),
		deniedDomains: toStringArray(obj.deniedDomains, s => s.toLowerCase()),
		auditLogPath:
			typeof obj.auditLogPath === "string" && obj.auditLogPath.trim()
				? obj.auditLogPath.trim()
				: fallback.auditLogPath,
		allowOnce: false,
	};
}

/** Decide whether a finding should block execution under the active Shield mode & allowlist. */
export function shouldBlockFinding(finding: SecurityFinding, config: ShieldConfig): boolean {
	if (config.mode === "off" || config.mode === "audit") return false;
	if (config.allowedRules.includes(finding.ruleId.toUpperCase())) return false;
	if (finding.blockAt === "never") return false;
	if (finding.blockAt === "standard") return config.mode === "standard" || config.mode === "strict";
	if (finding.blockAt === "strict") return config.mode === "strict";
	return false;
}

/** Return findings filtered by rule allowlist, sorted highest-severity first. */
export function filterAndSortFindings(findings: readonly SecurityFinding[], config?: ShieldConfig): SecurityFinding[] {
	const allowed = new Set((config?.allowedRules ?? []).map(r => r.toUpperCase()));
	const seen = new Set<string>();
	const filtered: SecurityFinding[] = [];
	for (const finding of findings) {
		if (allowed.has(finding.ruleId.toUpperCase())) continue;
		const dedupKey = `${finding.ruleId}|${finding.file ?? ""}|${finding.line ?? ""}|${finding.evidence ?? ""}`;
		if (seen.has(dedupKey)) continue;
		seen.add(dedupKey);
		filtered.push(finding);
	}
	return filtered.sort((a, b) => SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity]);
}

/** Safely truncate evidence strings so audit logs & UI notices stay readable. */
export function truncateEvidence(text: string, maxLength = 140): string {
	const compact = text.replace(/\s+/g, " ").trim();
	if (compact.length <= maxLength) return compact;
	return `${compact.slice(0, Math.max(0, maxLength - 1))}…`;
}

export function isShieldMode(value: string): value is ShieldMode {
	return (SHIELD_MODES as readonly string[]).includes(value);
}
