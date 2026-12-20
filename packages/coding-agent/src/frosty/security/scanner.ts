/**
 * Fast local static security scanner (SAST + secrets + Trojan Source) with
 * SARIF 2.1.0 export for Frosty Shield (`/scan` and `frosty_security_scan`).
 */

import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { FROSTY_VERSION } from "../version";
import { inspectUnicodeStealth } from "./injection-guard";
import { inspectSecretsInText } from "./secret-guard";
import { filterAndSortFindings, type SecurityFinding, truncateEvidence } from "./types";

interface SastRule {
	ruleId: string;
	severity: SecurityFinding["severity"];
	title: string;
	description: string;
	remediation: string;
	cwe: string;
	/** File extensions or basename patterns this rule applies to. */
	fileFilter: RegExp;
	pattern: RegExp;
	/** Optional predicate to filter false positives on the matched line. */
	isBenignLine?: (line: string) => boolean;
}

const JS_TS_RE = /\.(?:[cm]?[jt]sx?)$/i;
const PY_RE = /\.py$/i;
const CODE_RE = /\.(?:[cm]?[jt]sx?|py|go|rb|php|java|rs|sh|bash|zsh)$/i;
const WORKFLOW_RE = /(?:^|\/)\.github\/workflows\/[^/]+\.ya?ml$/i;
const DOCKERFILE_RE = /(?:^|\/)(?:Dockerfile(?:\.[a-z0-9_.-]+)?|.*\.dockerfile)$/i;

const SAST_RULES: readonly SastRule[] = [
	{
		ruleId: "SHIELD-SAST-001",
		severity: "high",
		title: "Potential OS command injection via interpolated shell execution",
		description: "Shell execution API receives dynamically interpolated input instead of an argv array.",
		remediation:
			"Use `execFile`/`spawn` with an explicit argument array (`shell: false`) instead of interpolated shell strings.",
		cwe: "CWE-78",
		fileFilter: JS_TS_RE,
		pattern: /\b(?:exec|execSync)\s*\(\s*(?:`[^`]*\$\{[^}]+\}[^`]*`|[^,\n)]+\+\s*[A-Za-z_$])/,
		isBenignLine: line => /^\s*(?:\/\/|\*)/.test(line),
	},
	{
		ruleId: "SHIELD-SAST-001",
		severity: "high",
		title: "Potential OS command injection in Python (shell=True / os.system)",
		description: "Python process call invokes a shell with potentially untrusted command strings.",
		remediation:
			"Pass a list of arguments to `subprocess.run([...], shell=False)` instead of `shell=True` or `os.system`.",
		cwe: "CWE-78",
		fileFilter: PY_RE,
		pattern:
			/\b(?:subprocess\.(?:run|Popen|call|check_output|check_call)\s*\([^\n]*shell\s*=\s*True|os\.system\s*\(\s*(?:f["']|[^)"']+\+))/,
		isBenignLine: line => /^\s*#/.test(line),
	},
	{
		ruleId: "SHIELD-SAST-002",
		severity: "high",
		title: "Dynamic code execution via eval() or new Function()",
		description: "Evaluating dynamic strings as executable code enables arbitrary code execution when tainted.",
		remediation:
			"Replace `eval()`/`new Function()` with structured parsers (e.g. `JSON.parse`) or explicit dispatch tables.",
		cwe: "CWE-95",
		fileFilter: JS_TS_RE,
		pattern: /(?<![.\w])(?:eval\s*\(\s*(?!["'`][^"'`]*["'`]\s*\))|new\s+Function\s*\()/,
		isBenignLine: line => /^\s*(?:\/\/|\*)/.test(line),
	},
	{
		ruleId: "SHIELD-SAST-003",
		severity: "high",
		title: "Potential SQL injection via string interpolation",
		description: "SQL query string interpolates variables directly instead of using parameterized bindings.",
		remediation:
			"Use parameterized queries / prepared statements (`$1`, `?`) rather than template literals or string concatenation.",
		cwe: "CWE-89",
		fileFilter: /\.(?:[cm]?[jt]sx?|py|php|rb|go|java)$/i,
		pattern:
			/(?:\.(?:query|execute|raw)\s*\(\s*`[^`]*\b(?:SELECT|INSERT|UPDATE|DELETE|DROP)\b[^`]*\$\{[^}]+\}|\.(?:query|execute)\s*\(\s*f["'][^"']*\b(?:SELECT|INSERT|UPDATE|DELETE)\b[^"']*\{)/i,
		isBenignLine: line => /^\s*(?:\/\/|\*|#)/.test(line),
	},
	{
		ruleId: "SHIELD-SAST-004",
		severity: "high",
		title: "Unsafe deserialization (pickle / yaml.load without SafeLoader)",
		description:
			"Deserializing untrusted input with `pickle`, `marshal`, or unsafe `yaml.load` allows arbitrary code execution.",
		remediation: "Use `json.loads` or `yaml.safe_load` / `Loader=yaml.SafeLoader` for untrusted data.",
		cwe: "CWE-502",
		fileFilter: PY_RE,
		pattern:
			/\b(?:pickle\.loads?|marshal\.loads?)\s*\(|\byaml\.load\s*\((?![^\n)]*(?:SafeLoader|CSafeLoader|BaseLoader))/,
		isBenignLine: line => /^\s*#/.test(line),
	},
	{
		ruleId: "SHIELD-SAST-005",
		severity: "high",
		title: "Potential XSS via unsafe DOM/HTML sink",
		description: "Writing unescaped data to `dangerouslySetInnerHTML`, `innerHTML`, or `document.write` enables XSS.",
		remediation: "Use safe text bindings (`textContent`) or sanitize HTML strictly with DOMPurify before rendering.",
		cwe: "CWE-79",
		fileFilter: JS_TS_RE,
		pattern: /\b(?:dangerouslySetInnerHTML\s*=|\.innerHTML\s*=|document\.write\s*\()/,
		isBenignLine: line => /^\s*(?:\/\/|\*)/.test(line),
	},
	{
		ruleId: "SHIELD-SAST-006",
		severity: "high",
		title: "TLS certificate verification disabled in code",
		description: "Disabling certificate verification exposes connections to MITM interception.",
		remediation:
			"Remove `rejectUnauthorized: false`, `verify=False`, `InsecureSkipVerify: true`, or `NODE_TLS_REJECT_UNAUTHORIZED = '0'`.",
		cwe: "CWE-295",
		fileFilter: CODE_RE,
		pattern:
			/(?:rejectUnauthorized\s*:\s*false\b|NODE_TLS_REJECT_UNAUTHORIZED\s*=\s*["']0["']|\bverify\s*=\s*False\b|InsecureSkipVerify\s*:\s*true\b|ssl\._create_unverified_context\b)/,
		isBenignLine: line => /^\s*(?:\/\/|\*|#)/.test(line),
	},
	{
		ruleId: "SHIELD-SAST-007",
		severity: "medium",
		title: "Weak or deprecated cryptographic algorithm (MD5/SHA1/DES/RC4)",
		description:
			"MD5, SHA-1, DES, and RC4 are cryptographically broken for signatures, passwords, or security tokens.",
		remediation:
			"Use SHA-256/SHA-3 for integrity, Argon2id/scrypt/bcrypt for passwords, and AES-256-GCM/ChaCha20-Poly1305 for encryption.",
		cwe: "CWE-327",
		fileFilter: CODE_RE,
		pattern:
			/\b(?:createHash\s*\(\s*["'](?:md5|sha1)["']\s*\)|hashlib\.(?:md5|sha1)\s*\(|createCipheriv\s*\(\s*["'](?:des|rc4|bf))/i,
		isBenignLine: line => /^\s*(?:\/\/|\*|#)/.test(line),
	},
	{
		ruleId: "SHIELD-SAST-008",
		severity: "high",
		title: "GitHub Actions script injection via untrusted event expression",
		description:
			"Interpolating untrusted `${{ github.event.* }}` values directly inside `run:` allows arbitrary shell execution in CI.",
		remediation: 'Pass untrusted event fields via an intermediate `env:` variable and quote `"$VAR"` inside `run:`.',
		cwe: "CWE-94",
		fileFilter: WORKFLOW_RE,
		pattern:
			/\$\{\{\s*github\.event\.(?:issue\.(?:title|body)|pull_request\.(?:title|body|head\.ref|head\.label)|comment\.body|review\.body|head_commit\.message|discussion\.(?:title|body)|pages\[\d+\]\.page_name)\s*\}\}/,
	},
	{
		ruleId: "SHIELD-SAST-009",
		severity: "medium",
		title: "Overly permissive container root user or world-writable chmod 777",
		description: "Running containers as root or granting 0777 permissions widens blast radius on compromise.",
		remediation:
			"Drop privileges to a dedicated non-root `USER` and apply least-privilege permissions (`0755`/`0644`/`0600`).",
		cwe: "CWE-250",
		fileFilter: DOCKERFILE_RE,
		pattern: /^\s*(?:USER\s+root\b|RUN\b[^\n]*\bchmod\s+(?:-R\s+)?0?777\b)/i,
	},
	{
		ruleId: "SHIELD-SAST-010",
		severity: "high",
		title: "JWT signature verification disabled or 'none' algorithm permitted",
		description: "Accepting unverified JWTs or `alg: none` allows attackers to forge arbitrary identity claims.",
		remediation: "Always verify JWT signatures with an explicit allowlisted algorithm (`RS256`, `ES256`, `EdDSA`).",
		cwe: "CWE-347",
		fileFilter: CODE_RE,
		pattern: /(?:algorithms\s*[:=]\s*\[[^\]]*["']none["'][^\]]*\]|verify_signature["']?\s*:\s*False\b)/i,
		isBenignLine: line => /^\s*(?:\/\/|\*|#)/.test(line),
	},
];

const SKIP_DIRS = new Set([
	".git",
	"node_modules",
	"dist",
	"build",
	"out",
	"target",
	".next",
	".nuxt",
	".venv",
	"venv",
	"__pycache__",
	".cache",
	"coverage",
	".turbo",
]);

const BINARY_EXT_RE =
	/\.(?:png|jpe?g|gif|webp|ico|svgz|pdf|zip|gz|tgz|tar|bz2|xz|7z|wasm|node|so|dylib|dll|exe|bin|woff2?|ttf|otf|mp3|mp4|mov|webm|sqlite|db|lockb)$/i;

export interface WorkspaceScanOptions {
	cwd: string;
	/** Optional file or directory path relative to `cwd` (defaults to `cwd`). */
	targetPath?: string;
	/** Scan only staged git files (`git diff --cached --name-only`). */
	stagedOnly?: boolean;
	/** Maximum number of files to scan (default 500). */
	maxFiles?: number;
	/** Maximum bytes per file (default 512 KiB). */
	maxFileBytes?: number;
}

export interface WorkspaceScanResult {
	scannedFiles: number;
	skippedFiles: number;
	truncated: boolean;
	findings: SecurityFinding[];
	durationMs: number;
}

function collectFilesRecursive(
	root: string,
	maxFiles: number,
	out: string[],
	state: { skipped: number; truncated: boolean },
): void {
	if (out.length >= maxFiles) {
		state.truncated = true;
		return;
	}
	let stat: fs.Stats;
	try {
		stat = fs.lstatSync(root);
	} catch {
		state.skipped++;
		return;
	}
	if (stat.isSymbolicLink()) {
		state.skipped++;
		return;
	}
	if (stat.isFile()) {
		if (BINARY_EXT_RE.test(root)) {
			state.skipped++;
			return;
		}
		out.push(root);
		return;
	}
	if (!stat.isDirectory()) return;

	let entries: fs.Dirent[];
	try {
		entries = fs.readdirSync(root, { withFileTypes: true });
	} catch {
		state.skipped++;
		return;
	}

	entries.sort((a, b) => a.name.localeCompare(b.name));
	for (const entry of entries) {
		if (out.length >= maxFiles) {
			state.truncated = true;
			return;
		}
		if (entry.isSymbolicLink()) {
			state.skipped++;
			continue;
		}
		if (entry.isDirectory()) {
			if (SKIP_DIRS.has(entry.name)) continue;
			collectFilesRecursive(path.join(root, entry.name), maxFiles, out, state);
		} else if (entry.isFile()) {
			if (BINARY_EXT_RE.test(entry.name)) {
				state.skipped++;
				continue;
			}
			out.push(path.join(root, entry.name));
		}
	}
}

/** Scan a single file's contents for secrets, Trojan Source Unicode, and SAST vulnerabilities. */
export function scanSourceText(content: string, displayFile: string): SecurityFinding[] {
	if (!content) return [];
	const normalizedFile = displayFile.replace(/\\/g, "/");
	const findings: SecurityFinding[] = [];

	findings.push(...inspectSecretsInText(content, normalizedFile));
	findings.push(...inspectUnicodeStealth(content, normalizedFile));

	const applicableRules = SAST_RULES.filter(rule => rule.fileFilter.test(normalizedFile));
	if (applicableRules.length > 0) {
		const lines = content.split(/\r?\n/);
		for (let i = 0; i < lines.length; i++) {
			const lineText = lines[i]!;
			for (const rule of applicableRules) {
				if (rule.isBenignLine?.(lineText)) continue;
				const match = lineText.match(rule.pattern);
				if (!match) continue;
				findings.push({
					ruleId: rule.ruleId,
					category: "sast",
					severity: rule.severity,
					title: rule.title,
					description: rule.description,
					evidence: truncateEvidence(lineText),
					remediation: rule.remediation,
					blockAt: "never",
					file: normalizedFile,
					line: i + 1,
					cwe: rule.cwe,
				});
			}
		}
	}

	return filterAndSortFindings(findings);
}

/** Scan a workspace directory, single target file, or staged git files. */
export function scanWorkspaceSecurity(options: WorkspaceScanOptions): WorkspaceScanResult {
	const started = Date.now();
	const maxFiles = options.maxFiles ?? 500;
	const maxFileBytes = options.maxFileBytes ?? 512 * 1024;
	const state = { skipped: 0, truncated: false };
	const files: string[] = [];

	if (options.stagedOnly) {
		try {
			const out = execFileSync("git", ["diff", "--cached", "--name-only", "--diff-filter=ACMR"], {
				cwd: options.cwd,
				encoding: "utf8",
				stdio: ["ignore", "pipe", "ignore"],
			});
			for (const rel of out
				.split(/\r?\n/)
				.map(s => s.trim())
				.filter(Boolean)) {
				if (files.length >= maxFiles) {
					state.truncated = true;
					break;
				}
				const abs = path.resolve(options.cwd, rel);
				if (!BINARY_EXT_RE.test(abs) && fs.existsSync(abs)) {
					files.push(abs);
				}
			}
		} catch {
			// Not a git repo or no staged files
		}
	} else {
		const targetAbs = options.targetPath ? path.resolve(options.cwd, options.targetPath) : path.resolve(options.cwd);
		collectFilesRecursive(targetAbs, maxFiles, files, state);
	}

	const allFindings: SecurityFinding[] = [];
	let scannedFiles = 0;

	for (const filePath of files) {
		try {
			const stat = fs.statSync(filePath);
			if (stat.size > maxFileBytes) {
				state.skipped++;
				continue;
			}
			const buf = fs.readFileSync(filePath);
			// Skip binary files containing NUL bytes in first 4 KiB
			const probeLen = Math.min(buf.length, 4096);
			let hasNull = false;
			for (let i = 0; i < probeLen; i++) {
				if (buf[i] === 0) {
					hasNull = true;
					break;
				}
			}
			if (hasNull) {
				state.skipped++;
				continue;
			}
			const text = buf.toString("utf8");
			const rel = path.relative(options.cwd, filePath) || path.basename(filePath);
			allFindings.push(...scanSourceText(text, rel));
			scannedFiles++;
		} catch {
			state.skipped++;
		}
	}

	return {
		scannedFiles,
		skippedFiles: state.skipped,
		truncated: state.truncated,
		findings: filterAndSortFindings(allFindings),
		durationMs: Date.now() - started,
	};
}

/** Export static scan findings to SARIF 2.1.0 format. */
export function scanFindingsToSarif(findings: readonly SecurityFinding[]): Record<string, unknown> {
	const rulesMap = new Map<string, Record<string, unknown>>();
	for (const f of findings) {
		if (!rulesMap.has(f.ruleId)) {
			rulesMap.set(f.ruleId, {
				id: f.ruleId,
				name: f.ruleId,
				shortDescription: { text: f.title },
				fullDescription: { text: f.description },
				help: f.remediation ? { text: f.remediation } : undefined,
				properties: {
					category: f.category,
					severity: f.severity,
					...(f.cwe ? { tags: [f.cwe] } : {}),
				},
			});
		}
	}

	return {
		$schema: "https://json.schemastore.org/sarif-2.1.0.json",
		version: "2.1.0",
		runs: [
			{
				tool: {
					driver: {
						name: "frosty.omp-scanner",
						version: FROSTY_VERSION,
						informationUri: "https://github.com/Refusedchalice/frosty.omp",
						rules: Array.from(rulesMap.values()),
					},
				},
				results: findings.map(f => ({
					ruleId: f.ruleId,
					level:
						f.severity === "critical" || f.severity === "high"
							? "error"
							: f.severity === "medium"
								? "warning"
								: "note",
					message: { text: `${f.title}${f.evidence ? ` — ${f.evidence}` : ""}` },
					locations: f.file
						? [
								{
									physicalLocation: {
										artifactLocation: { uri: f.file },
										...(f.line ? { region: { startLine: f.line } } : {}),
									},
								},
							]
						: undefined,
					properties: {
						severity: f.severity,
						category: f.category,
						...(f.cwe ? { cwe: f.cwe } : {}),
					},
				})),
			},
		],
	};
}

/** Format a concise human-readable report for `/scan`. */
export function formatScanReport(result: WorkspaceScanResult, maxItems = 20): string {
	const counts = { critical: 0, high: 0, medium: 0, low: 0 };
	for (const f of result.findings) counts[f.severity]++;

	const header = [
		`Frosty Security Scan: ${result.scannedFiles} file(s) scanned in ${result.durationMs}ms${result.truncated ? " (limit reached)" : ""}`,
		`  Findings: ${result.findings.length} total (critical: ${counts.critical}, high: ${counts.high}, medium: ${counts.medium}, low: ${counts.low})`,
	];

	if (result.findings.length === 0) {
		header.push("  Status: CLEAN — no hardcoded secrets, SAST flaws, or Trojan Source Unicode detected.");
		return header.join("\n");
	}

	for (const f of result.findings.slice(0, maxItems)) {
		const loc = f.file ? `${f.file}${f.line ? `:${f.line}` : ""}` : "<input>";
		header.push(`  [${f.severity.toUpperCase()}] ${f.ruleId} ${loc} — ${f.title}`);
		if (f.evidence) header.push(`      evidence: ${f.evidence}`);
	}

	if (result.findings.length > maxItems) {
		header.push(
			`  ...and ${result.findings.length - maxItems} more finding(s). Export full details with /scan --sarif report.sarif`,
		);
	}
	return header.join("\n");
}
