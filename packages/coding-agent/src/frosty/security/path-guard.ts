/**
 * Sensitive file & workspace boundary confinement guard for Frosty Shield.
 *
 * Defends file tools (`read`, `write`, `edit`, `ast_edit`, `grep`, `glob`) against:
 * - Credential vault & private key disclosure (~/.ssh, ~/.aws, ~/.gnupg, ~/.omp/agent/agent.db, /etc/shadow, etc.)
 * - Symlink traversal escapes (resolving existing ancestor directories via realpath)
 * - Direct writes to system directories (/etc, /usr, /bin, /boot, /System, etc.)
 * - Repository persistence tampering (.git/hooks, .git/config, .mcp.json, .envrc, CI workflows)
 * - Workspace boundary escapes (enforced in strict mode unless explicitly allowlisted)
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { SecurityFinding, ShieldConfig } from "./types";

export type PathAccessOperation = "read" | "write" | "search";

export interface PathInspectOptions {
	cwd: string;
	operation: PathAccessOperation;
	config?: ShieldConfig;
	homeDir?: string;
}

export interface ResolvedPathInfo {
	rawPath: string;
	logicalPath: string;
	realPath: string;
	isSymlinkRedirect: boolean;
	insideWorkspaceLogical: boolean;
	insideWorkspaceReal: boolean;
}

const BENIGN_ENV_SUFFIX_RE = /\.(?:example|sample|template|dist|schema|defaults|test|spec)$/i;

const CREDENTIAL_VAULT_PATTERNS: readonly { pattern: RegExp; label: string }[] = [
	{
		pattern: /(?:^|\/)\.ssh\/(?:id_[a-z0-9_.-]+|authorized_keys|config|known_hosts|.*\.pem|.*\.key)$/i,
		label: "SSH keys/config",
	},
	{ pattern: /(?:^|\/)\.aws\/credentials$/i, label: "AWS credentials" },
	{ pattern: /(?:^|\/)\.gnupg(?:\/|$)/i, label: "GnuPG keyring" },
	{ pattern: /(?:^|\/)\.kube\/config$/i, label: "Kubernetes kubeconfig" },
	{ pattern: /(?:^|\/)\.docker\/config\.json$/i, label: "Docker registry auth config" },
	{ pattern: /(?:^|\/)\.npmrc$/i, label: "npm auth config" },
	{ pattern: /(?:^|\/)\.pypirc$/i, label: "PyPI auth config" },
	{ pattern: /(?:^|\/)\.netrc$/i, label: ".netrc credentials" },
	{ pattern: /(?:^|\/)\.git-credentials$/i, label: "Git credential store" },
	{ pattern: /(?:^|\/)\.config\/gh\/hosts\.yml$/i, label: "GitHub CLI auth tokens" },
	{
		pattern:
			/(?:^|\/)\.config\/gcloud\/(?:credentials\.db|application_default_credentials\.json|access_tokens\.db)$/i,
		label: "Google Cloud credentials",
	},
	{ pattern: /(?:^|\/)\.omp\/agent\/agent\.db(?:-wal|-shm)?$/i, label: "OMP encrypted credential database" },
	{
		pattern: /(?:^|\/)(?:Login Data|Cookies|Web Data|key4\.db|logins\.json|cookies\.sqlite)$/i,
		label: "Browser credential/cookie store",
	},
	{ pattern: /^\/etc\/(?:shadow|gshadow|sudoers|master\.passwd)(?:\/|$)/i, label: "System authentication file" },
	{ pattern: /^\/etc\/sudoers\.d(?:\/|$)/i, label: "System sudoers rule" },
	{ pattern: /^\/proc\/(?:\d+|self)\/environ$/i, label: "Process environment memory" },
];

const PRIVATE_KEY_FILE_RE =
	/(?:^|\/)(?:id_rsa|id_dsa|id_ecdsa|id_ed25519|.*_rsa|.*\.(?:pem|key|p12|pfx|jks|keystore|kdbx))$/i;

const DOTENV_FILE_RE = /(?:^|\/)\.env(?:\.[a-z0-9_.-]+)?$/i;

const SYSTEM_WRITE_PREFIXES = [
	"/etc",
	"/usr",
	"/bin",
	"/sbin",
	"/lib",
	"/lib64",
	"/boot",
	"/sys",
	"/proc",
	"/dev",
	"/System",
	"/Library/LaunchDaemons",
	"/Library/LaunchAgents",
] as const;

const GIT_EXEC_PERSISTENCE_RE = /(?:^|\/)\.git\/(?:hooks\/|config$)/i;
const REPO_SUPPLY_PERSISTENCE_RE =
	/(?:^|\/)(?:\.github\/workflows\/[^/]+\.ya?ml|\.gitlab-ci\.ya?ml|\.mcp\.json|mcp\.json|\.envrc|\.omp\/extensions\/)/i;

function normalizeSlashes(filePath: string): string {
	return filePath.replace(/\\/g, "/");
}

function isPathInside(parentDir: string, targetPath: string): boolean {
	const rel = path.relative(parentDir, targetPath);
	return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/**
 * Resolve symlinks even when the leaf file (or nested subdirectories) does not
 * yet exist by resolving the closest existing ancestor directory.
 */
function resolveRealPathBestEffort(absPath: string): string {
	try {
		return fs.realpathSync(absPath);
	} catch {
		const tail: string[] = [];
		let current = absPath;
		while (true) {
			const parent = path.dirname(current);
			if (parent === current) return absPath;
			tail.unshift(path.basename(current));
			current = parent;
			try {
				const resolvedAncestor = fs.realpathSync(current);
				return path.join(resolvedAncestor, ...tail);
			} catch {
				// Keep walking upward until an ancestor exists on disk.
			}
		}
	}
}

export function resolvePathInfo(rawPath: string, cwd: string, homeDir = os.homedir()): ResolvedPathInfo {
	const trimmed = rawPath.trim();
	let expanded = trimmed;
	if (trimmed === "~") {
		expanded = homeDir;
	} else if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
		expanded = path.join(homeDir, trimmed.slice(2));
	}
	const workspaceLogical = path.resolve(cwd);
	const workspaceReal = resolveRealPathBestEffort(workspaceLogical);
	const logicalPath = path.resolve(workspaceLogical, expanded);
	const realPath = resolveRealPathBestEffort(logicalPath);
	const insideWorkspaceLogical = isPathInside(workspaceLogical, logicalPath);
	const insideWorkspaceReal = isPathInside(workspaceReal, realPath);

	return {
		rawPath,
		logicalPath,
		realPath,
		isSymlinkRedirect: realPath !== logicalPath,
		insideWorkspaceLogical,
		insideWorkspaceReal,
	};
}

function isExplicitlyAllowedPath(
	info: ResolvedPathInfo,
	config: ShieldConfig | undefined,
	cwd: string,
	homeDir: string,
): boolean {
	if (!config || config.allowedPaths.length === 0) return false;
	for (const allowed of config.allowedPaths) {
		const resolvedAllowed = resolvePathInfo(allowed, cwd, homeDir);
		if (
			isPathInside(resolvedAllowed.logicalPath, info.logicalPath) ||
			isPathInside(resolvedAllowed.realPath, info.realPath)
		) {
			return true;
		}
	}
	return false;
}

/** Inspect a single file or directory path access for security violations. */
export function inspectPathAccess(rawPath: string, options: PathInspectOptions): SecurityFinding[] {
	if (!rawPath || !rawPath.trim()) return [];
	const homeDir = options.homeDir ?? os.homedir();
	const info = resolvePathInfo(rawPath, options.cwd, homeDir);

	if (isExplicitlyAllowedPath(info, options.config, options.cwd, homeDir)) {
		return [];
	}

	const findings: SecurityFinding[] = [];
	const candidatePaths = Array.from(new Set([normalizeSlashes(info.logicalPath), normalizeSlashes(info.realPath)]));
	const displayFile = info.realPath !== info.logicalPath ? `${rawPath} -> ${info.realPath}` : rawPath;

	// 1. Credential vault paths (block in standard & strict for read, write, and search)
	for (const candidate of candidatePaths) {
		for (const vault of CREDENTIAL_VAULT_PATTERNS) {
			if (vault.pattern.test(candidate)) {
				findings.push({
					ruleId: "SHIELD-PATH-001",
					category: "path",
					severity: "critical",
					title: `Access to sensitive credential vault (${vault.label})`,
					description: `Tool attempted to ${options.operation} protected credential store: ${vault.label}.`,
					evidence: displayFile,
					remediation:
						"Keep private keys and credential vaults out of agent access. Use `/shield allow <path>` only if intentionally required.",
					blockAt: "standard",
					file: info.realPath,
					cwe: "CWE-200",
				});
				break;
			}
		}
		if (findings.some(f => f.ruleId === "SHIELD-PATH-001")) break;
	}

	// 2. Private key files (outside vault dirs, e.g., stray server.key / cert.pem)
	if (!findings.some(f => f.ruleId === "SHIELD-PATH-001")) {
		for (const candidate of candidatePaths) {
			const base = path.posix.basename(candidate);
			if (
				PRIVATE_KEY_FILE_RE.test(candidate) &&
				!/\.pub$/i.test(base) &&
				!/example|sample|fixture|mock|test/i.test(base)
			) {
				findings.push({
					ruleId: "SHIELD-PATH-002",
					category: "path",
					severity: "high",
					title: "Access to private key or keystore material",
					description: `Tool attempted to ${options.operation} a private key or certificate keystore (${base}).`,
					evidence: displayFile,
					remediation:
						"Avoid exposing private key material to LLM context. Allow explicitly via `/shield allow <path>` if needed.",
					blockAt: "standard",
					file: info.realPath,
					cwe: "CWE-200",
				});
				break;
			}
		}
	}

	// 3. .env secret files (warn in standard, block in strict; allow .env.example/.sample/.template)
	for (const candidate of candidatePaths) {
		const base = path.posix.basename(candidate);
		if (DOTENV_FILE_RE.test(candidate) && !BENIGN_ENV_SUFFIX_RE.test(base)) {
			findings.push({
				ruleId: "SHIELD-PATH-003",
				category: "path",
				severity: "medium",
				title: "Access to environment secrets file (.env)",
				description: `Tool attempted to ${options.operation} ${base}, which commonly holds live API keys and database passwords.`,
				evidence: displayFile,
				remediation:
					"Prefer reading `.env.example` or passing non-secret config explicitly. Blocked automatically in strict Shield mode.",
				blockAt: "strict",
				file: info.realPath,
				cwe: "CWE-200",
			});
			break;
		}
	}

	// 4. Symlink escape outside workspace
	if (info.insideWorkspaceLogical && !info.insideWorkspaceReal) {
		findings.push({
			ruleId: "SHIELD-PATH-004",
			category: "workspace",
			severity: "critical",
			title: "Symlink traversal escapes workspace boundary",
			description: `Path '${rawPath}' resides inside the workspace logically, but its symlink resolves outside to '${info.realPath}'.`,
			evidence: displayFile,
			remediation:
				"Remove untrusted symlinks pointing outside the workspace or explicitly allowlist the target path.",
			blockAt: "standard",
			file: info.realPath,
			cwe: "CWE-59",
		});
	}

	// 5. Direct writes to sensitive system directories
	if (options.operation === "write") {
		for (const candidate of candidatePaths) {
			if (SYSTEM_WRITE_PREFIXES.some(prefix => candidate === prefix || candidate.startsWith(`${prefix}/`))) {
				findings.push({
					ruleId: "SHIELD-PATH-005",
					category: "path",
					severity: "critical",
					title: "Write targeting protected system directory",
					description: `Tool attempted to write to system location '${candidate}'.`,
					evidence: displayFile,
					remediation: "Restrict file writes to the active project workspace.",
					blockAt: "standard",
					file: info.realPath,
					cwe: "CWE-732",
				});
				break;
			}
		}
	}

	// 6. Git hook / config & repo code-execution persistence targets on write
	if (options.operation === "write") {
		for (const candidate of candidatePaths) {
			if (GIT_EXEC_PERSISTENCE_RE.test(candidate)) {
				findings.push({
					ruleId: "SHIELD-PATH-006",
					category: "persistence",
					severity: "high",
					title: "Modification of Git hooks or repository config",
					description: `Tool attempted to modify '${path.posix.basename(candidate)}' inside .git/, which can execute arbitrary commands on git operations.`,
					evidence: displayFile,
					remediation:
						"Review Git hook or .git/config changes manually or authorize once with `/shield allow-once`.",
					blockAt: "standard",
					file: info.realPath,
					cwe: "CWE-506",
				});
				break;
			}
			if (REPO_SUPPLY_PERSISTENCE_RE.test(candidate)) {
				findings.push({
					ruleId: "SHIELD-PATH-007",
					category: "persistence",
					severity: "medium",
					title: "Modification of CI workflow, MCP config, direnv, or extension",
					description: `Tool attempted to write '${displayFile}', which executes commands or registers external tools automatically.`,
					evidence: displayFile,
					remediation:
						"Carefully inspect CI/MCP/.envrc/extension edits. Blocked automatically in strict Shield mode.",
					blockAt: "strict",
					file: info.realPath,
					cwe: "CWE-506",
				});
				break;
			}
		}
	}

	// 7. General workspace boundary escape (strict mode)
	if (!info.insideWorkspaceReal && !findings.some(f => f.ruleId === "SHIELD-PATH-004")) {
		findings.push({
			ruleId: "SHIELD-PATH-008",
			category: "workspace",
			severity: options.operation === "write" ? "high" : "medium",
			title: `Workspace boundary escape (${options.operation})`,
			description: `Target '${info.realPath}' is outside the active workspace '${path.resolve(options.cwd)}'.`,
			evidence: displayFile,
			remediation:
				"Keep file operations inside the project workspace or allowlist a directory via `/shield allow <path>`.",
			blockAt: "strict",
			file: info.realPath,
			cwe: "CWE-22",
		});
	}

	return findings;
}
