/**
 * Host & OMP configuration security posture auditor for Frosty Shield (`/shield posture`).
 *
 * Evaluates live OMP settings, Frosty Shield policy, POSIX file permissions on
 * sensitive credential stores, and inherited process secret environment exposure.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { lookup } from "../../config/registry";
import type { Settings } from "../../config/settings";
import { SECRET_ENV_PATTERNS } from "../../secrets/patterns";
import type { SecuritySeverity, ShieldConfig } from "./types";

export interface PostureCheck {
	id: string;
	status: "pass" | "warn" | "fail";
	severity: SecuritySeverity;
	title: string;
	detail: string;
	remediation?: string;
}

export interface SecurityPostureReport {
	score: number;
	grade: "A" | "B" | "C" | "D" | "F";
	checks: PostureCheck[];
	exposedSecretEnvCount: number;
}

export interface PostureAuditOptions {
	settings?: Settings;
	shieldConfig: ShieldConfig;
	cwd: string;
	env?: NodeJS.ProcessEnv;
	homeDir?: string;
}

const DANGEROUS_ALLOWED_ENV_RE =
	/^(?:PATH|LD_PRELOAD|LD_LIBRARY_PATH|LD_AUDIT|DYLD_INSERT_LIBRARIES|DYLD_LIBRARY_PATH|BASH_ENV|ENV|IFS|NODE_OPTIONS|PYTHONPATH|PYTHONSTARTUP|RUBYOPT|PERL5OPT|GIT_SSH_COMMAND|GIT_EXEC_PATH|.*_(?:RUNNER|WRAPPER))$/i;

function readSettingValue(settings: Settings | undefined, id: string): unknown {
	if (!settings) return undefined;
	const handle = lookup(id);
	if (!handle) return undefined;
	try {
		return handle.get(settings);
	} catch {
		return undefined;
	}
}

function checkFileModePermissions(filePath: string, label: string, id: string, checks: PostureCheck[]): void {
	if (process.platform === "win32") return;
	let stat: fs.Stats;
	try {
		stat = fs.statSync(filePath);
	} catch {
		return;
	}
	const perms = stat.mode & 0o777;
	const groupOrWorld = perms & 0o077;
	if (groupOrWorld !== 0) {
		const octal = perms.toString(8).padStart(3, "0");
		const targetMode = stat.isDirectory() ? "700" : "600";
		checks.push({
			id,
			status: "fail",
			severity: "high",
			title: `Overly permissive permissions on ${label}`,
			detail: `${filePath} has mode 0${octal} (readable/writable by group or other users).`,
			remediation: `Run \`chmod ${targetMode} "${filePath}"\`.`,
		});
	} else {
		checks.push({
			id,
			status: "pass",
			severity: "low",
			title: `${label} permissions properly restricted`,
			detail: `${filePath} is restricted to owner-only (0${perms.toString(8).padStart(3, "0")}).`,
		});
	}
}

export function auditSecurityPosture(options: PostureAuditOptions): SecurityPostureReport {
	const checks: PostureCheck[] = [];
	const env = options.env ?? process.env;
	const homeDir = options.homeDir ?? os.homedir();

	// 1. Frosty Shield runtime enforcement mode
	if (options.shieldConfig.mode === "off") {
		checks.push({
			id: "POSTURE-SHIELD",
			status: "fail",
			severity: "critical",
			title: "Frosty Shield runtime protection is disabled",
			detail: "Mode is 'off'; command, path, SSRF, secret-leak, and prompt-injection guards are inactive.",
			remediation: "Run `/shield mode standard` or `/shield mode strict`.",
		});
	} else if (options.shieldConfig.mode === "audit") {
		checks.push({
			id: "POSTURE-SHIELD",
			status: "warn",
			severity: "medium",
			title: "Frosty Shield is in audit-only mode",
			detail: "Threats are logged and warned, but dangerous tool calls are not blocked.",
			remediation: "Switch to `/shield mode standard` or `/shield mode strict` for active blocking.",
		});
	} else {
		checks.push({
			id: "POSTURE-SHIELD",
			status: "pass",
			severity: "low",
			title: `Frosty Shield active (${options.shieldConfig.mode})`,
			detail:
				options.shieldConfig.mode === "strict"
					? "Maximum defense-in-depth: workspace confinement, strict SSRF/egress, injection quarantine, and secret scrubbing."
					: "Standard guardrails active across commands, vaults, symlinks, SSRF metadata, secrets, and indirect injections.",
		});
	}

	// 2. OMP native secrets redaction
	const secretsEnabled = readSettingValue(options.settings, "secrets.enabled");
	if (secretsEnabled === "off") {
		checks.push({
			id: "POSTURE-SECRETS",
			status: "fail",
			severity: "high",
			title: "OMP outbound secret obfuscation is disabled (secrets.enabled=off)",
			detail: "Credentials pasted or exposed in context will not be obfuscated before leaving to LLM providers.",
			remediation: "Enable with `/frosty hardened` or set `secrets.enabled: on`.",
		});
	} else if (secretsEnabled === "auto") {
		checks.push({
			id: "POSTURE-SECRETS",
			status: "warn",
			severity: "low",
			title: "OMP secret obfuscation is in 'auto' mode",
			detail: "Pasted secrets are obfuscated, but env vars and built-in credential scanning are not active.",
			remediation: "Set `secrets.enabled: on` (or run `/frosty hardened`) for full outbound credential scanning.",
		});
	} else if (secretsEnabled === "on") {
		checks.push({
			id: "POSTURE-SECRETS",
			status: "pass",
			severity: "low",
			title: "OMP full outbound secret scanning enabled (secrets.enabled=on)",
			detail: "Env vars, secrets.yml, and built-in credential patterns are redacted before provider requests.",
		});
	}

	// 3. Git Guard
	const gitGuard = readSettingValue(options.settings, "bash.gitGuard");
	if (gitGuard === false) {
		checks.push({
			id: "POSTURE-GITGUARD",
			status: "warn",
			severity: "medium",
			title: "Git destructive-command guard is off (bash.gitGuard=false)",
			detail:
				"Agent shell commands can run `git reset --hard`, `git clean -fd`, or `git checkout` on main checkouts.",
			remediation: "Enable `bash.gitGuard: true` or run `/frosty hardened`.",
		});
	} else if (gitGuard === true) {
		checks.push({
			id: "POSTURE-GITGUARD",
			status: "pass",
			severity: "low",
			title: "Git destructive-command guard enabled (bash.gitGuard=true)",
			detail: "Destructive git operations are guarded on main checkouts.",
		});
	}

	// 4. Dangerous bash.allowedEnvVars
	const allowedEnvVars = readSettingValue(options.settings, "bash.allowedEnvVars");
	if (Array.isArray(allowedEnvVars) && allowedEnvVars.length > 0) {
		const risky = allowedEnvVars.filter(
			(v): v is string => typeof v === "string" && DANGEROUS_ALLOWED_ENV_RE.test(v),
		);
		if (risky.length > 0) {
			checks.push({
				id: "POSTURE-ENVVARS",
				status: "fail",
				severity: "critical",
				title: "Execution-altering variables allowed in bash.allowedEnvVars",
				detail: `Dangerous variables allowlisted: ${risky.join(", ")}.`,
				remediation:
					"Remove execution-altering variables (PATH, LD_PRELOAD, BASH_ENV, NODE_OPTIONS, *_WRAPPER) from `bash.allowedEnvVars`.",
			});
		}
	}

	// 5. Untrusted project MCP auto-loading & direnv
	const mcpProject = readSettingValue(options.settings, "mcp.enableProjectConfig");
	if (mcpProject === true) {
		checks.push({
			id: "POSTURE-MCP",
			status: "warn",
			severity: "medium",
			title: "Project-local MCP config auto-loading is enabled (mcp.enableProjectConfig=true)",
			detail: "Untrusted repositories containing `.mcp.json` or `mcp.json` can register local MCP servers.",
			remediation: "Set `mcp.enableProjectConfig: false` when reviewing untrusted third-party repositories.",
		});
	} else if (mcpProject === false) {
		checks.push({
			id: "POSTURE-MCP",
			status: "pass",
			severity: "low",
			title: "Project-local MCP auto-loading disabled",
			detail: "Repository `.mcp.json` files will not execute automatically.",
		});
	}

	const direnv = readSettingValue(options.settings, "bash.direnv");
	if (direnv === "auto") {
		checks.push({
			id: "POSTURE-DIRENV",
			status: "warn",
			severity: "low",
			title: "Embedded direnv auto-load is active (bash.direnv=auto)",
			detail: "Check `.envrc` files carefully in untrusted repositories.",
			remediation: "Set `bash.direnv: off` when auditing untrusted repositories.",
		});
	}

	// 6. Idle background recap data egress
	const recapEnabled = readSettingValue(options.settings, "recap.enabled");
	if (recapEnabled === true) {
		checks.push({
			id: "POSTURE-RECAP",
			status: "warn",
			severity: "low",
			title: "Idle away-recap background LLM calls enabled (recap.enabled=true)",
			detail: "Session context is summarized via an external LLM call while idle.",
			remediation: "Disable `recap.enabled` (Frosty default) via `/frosty eco` or `/frosty hardened`.",
		});
	}

	// 7. Sensitive file POSIX permissions
	checkFileModePermissions(
		path.join(homeDir, ".omp", "agent", "agent.db"),
		"OMP credential database",
		"POSTURE-PERM-OMPDB",
		checks,
	);
	checkFileModePermissions(path.join(homeDir, ".ssh"), "SSH directory (~/.ssh)", "POSTURE-PERM-SSH", checks);
	checkFileModePermissions(
		path.join(homeDir, ".aws", "credentials"),
		"AWS credentials file",
		"POSTURE-PERM-AWS",
		checks,
	);
	checkFileModePermissions(path.join(options.cwd, ".env"), "Workspace .env file", "POSTURE-PERM-ENV", checks);

	// 8. Inherited secret environment variable exposure count
	let exposedSecretEnvCount = 0;
	for (const [key, value] of Object.entries(env)) {
		if (!value || value.length < 8) continue;
		if (SECRET_ENV_PATTERNS.test(key)) exposedSecretEnvCount++;
	}
	if (exposedSecretEnvCount >= 10) {
		checks.push({
			id: "POSTURE-ENV-EXPOSURE",
			status: "warn",
			severity: "medium",
			title: `${exposedSecretEnvCount} secret-like environment variables inherited by process`,
			detail: "Child bash/eval processes inherit parent environment variables unless scoped.",
			remediation:
				"Keep `secrets.enabled=on` and Frosty Shield active; avoid exporting unused long-lived cloud keys globally.",
		});
	}

	// Score calculation (starts at 100, deducts by status & severity)
	let score = 100;
	for (const check of checks) {
		if (check.status === "pass") continue;
		if (check.status === "fail") {
			score -= check.severity === "critical" ? 30 : check.severity === "high" ? 20 : 10;
		} else if (check.status === "warn") {
			score -= check.severity === "high" ? 12 : check.severity === "medium" ? 8 : 4;
		}
	}
	score = Math.max(0, Math.min(100, score));
	const grade: SecurityPostureReport["grade"] =
		score >= 90 ? "A" : score >= 80 ? "B" : score >= 70 ? "C" : score >= 55 ? "D" : "F";

	return { score, grade, checks, exposedSecretEnvCount };
}

export function formatPostureReport(report: SecurityPostureReport): string {
	const lines: string[] = [
		`Frosty Security Posture Audit — Score: ${report.score}/100 (Grade ${report.grade})`,
		`  Inherited secret-like env vars: ${report.exposedSecretEnvCount}`,
	];
	for (const check of report.checks) {
		const badge = check.status === "pass" ? "PASS" : check.status === "warn" ? "WARN" : "FAIL";
		lines.push(`  [${badge}] ${check.title}`);
		lines.push(`        ${check.detail}`);
		if (check.remediation && check.status !== "pass") {
			lines.push(`        fix: ${check.remediation}`);
		}
	}
	return lines.join("\n");
}
