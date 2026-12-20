/**
 * Secret & credential leak prevention scanner for Frosty Shield.
 *
 * Scans outbound writes/edits, shell commits, tool results (in strict mode),
 * and workspace files (`/scan`) for live API keys, private keys, cloud tokens,
 * database URIs with embedded passwords, and high-entropy secret assignments,
 * with placeholder filtering to minimize false positives.
 */

import type { SecurityFinding } from "./types";

interface SecretRule {
	ruleId: string;
	severity: SecurityFinding["severity"];
	title: string;
	blockAt: SecurityFinding["blockAt"];
	pattern: RegExp;
	/** Optional capture group containing the secret value to evaluate/redact. */
	secretGroup?: number;
	/** Minimum Shannon entropy required (used for generic secret assignments). */
	minEntropy?: number;
}

const B = "(?<![A-Za-z0-9_-])";
const E = "(?![A-Za-z0-9_-])";

const PLACEHOLDER_RE =
	/(?:example|sample|dummy|fake|placeholder|changeme|change[_-]?me|replace[_-]?me|your[_-]|insert[_-]|redacted|not[_-]?a[_-]?secret|test[_-]?key|mock[_-]?token|xxxx+|000000|123456|abcdef|deadbeef)/i;

const TEMPLATE_EXPR_RE = /(?:\$\{[^}]+\}|\{\{[^}]+\}\}|<[A-Z0-9_ -]+>|process\.env\.|os\.environ)/;

const SECRET_RULES: readonly SecretRule[] = [
	{
		ruleId: "SHIELD-SEC-001",
		severity: "critical",
		title: "PEM / OpenSSH / PGP private key block",
		blockAt: "standard",
		pattern: /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----[\s\S]{16,4096}?-----END (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/g,
	},
	{
		ruleId: "SHIELD-SEC-002",
		severity: "critical",
		title: "AWS access key ID",
		blockAt: "standard",
		pattern: new RegExp(`${B}(?:AKIA|ASIA)[A-Z0-9]{16}${E}`, "g"),
	},
	{
		ruleId: "SHIELD-SEC-003",
		severity: "critical",
		title: "Anthropic API key",
		blockAt: "standard",
		pattern: new RegExp(`${B}sk-ant-(?:api\\d+-)?[A-Za-z0-9_-]{24,}${E}`, "g"),
	},
	{
		ruleId: "SHIELD-SEC-004",
		severity: "critical",
		title: "OpenAI API key",
		blockAt: "standard",
		pattern: new RegExp(`${B}(?:sk-proj-[A-Za-z0-9_-]{24,}|sk-[A-Za-z0-9]{20}T3BlbkFJ[A-Za-z0-9]{20})${E}`, "g"),
	},
	{
		ruleId: "SHIELD-SEC-005",
		severity: "critical",
		title: "GitHub personal/OAuth/app access token",
		blockAt: "standard",
		pattern: new RegExp(`${B}(?:gh[opusr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})${E}`, "g"),
	},
	{
		ruleId: "SHIELD-SEC-006",
		severity: "critical",
		title: "GitLab personal access token",
		blockAt: "standard",
		pattern: new RegExp(`${B}glpat-[A-Za-z0-9_-]{20,}${E}`, "g"),
	},
	{
		ruleId: "SHIELD-SEC-007",
		severity: "critical",
		title: "Stripe live API or webhook secret",
		blockAt: "standard",
		pattern: new RegExp(`${B}(?:(?:sk|rk)_live_[A-Za-z0-9]{20,}|whsec_[A-Za-z0-9]{24,})${E}`, "g"),
	},
	{
		ruleId: "SHIELD-SEC-008",
		severity: "critical",
		title: "Slack API token",
		blockAt: "standard",
		pattern: new RegExp(`${B}xox[abprs]-[A-Za-z0-9-]{16,}${E}`, "g"),
	},
	{
		ruleId: "SHIELD-SEC-009",
		severity: "critical",
		title: "Google API key",
		blockAt: "standard",
		pattern: new RegExp(`${B}AIza[0-9A-Za-z_-]{35}${E}`, "g"),
	},
	{
		ruleId: "SHIELD-SEC-010",
		severity: "critical",
		title: "npm, PyPI, or HuggingFace registry token",
		blockAt: "standard",
		pattern: new RegExp(`${B}(?:npm_[A-Za-z0-9]{30,}|pypi-AgE[A-Za-z0-9_-]{40,}|hf_[A-Za-z0-9]{30,})${E}`, "g"),
	},
	{
		ruleId: "SHIELD-SEC-011",
		severity: "critical",
		title: "SendGrid, Linear, Supabase, DigitalOcean, or Tailscale secret",
		blockAt: "standard",
		pattern: new RegExp(
			`${B}(?:SG\\.[A-Za-z0-9_-]{22}\\.[A-Za-z0-9_-]{43}|lin_api_[A-Za-z0-9]{30,}|sbp_[a-f0-9]{40}|do[po]_v1_[a-f0-9]{64}|tskey-(?:auth|api)-[A-Za-z0-9-]{20,})${E}`,
			"g",
		),
	},
	{
		ruleId: "SHIELD-SEC-012",
		severity: "critical",
		title: "Azure storage or service connection key",
		blockAt: "standard",
		pattern: /AccountKey=[A-Za-z0-9+/]{40,}={0,2}/g,
	},
	{
		ruleId: "SHIELD-SEC-013",
		severity: "high",
		title: "Database or broker URI with embedded password",
		blockAt: "standard",
		pattern:
			/\b(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|rediss?|amqps?):\/\/[^:@/\s'"]+:([^@/\s'"]{6,})@([^/\s'"]+)/gi,
		secretGroup: 1,
	},
	{
		ruleId: "SHIELD-SEC-014",
		severity: "high",
		title: "High-entropy hardcoded secret assignment",
		blockAt: "strict",
		pattern:
			/\b(?:api[_-]?key|api[_-]?secret|client[_-]?secret|secret[_-]?key|private[_-]?key|auth[_-]?token|access[_-]?token|signing[_-]?secret|jwt[_-]?secret|db[_-]?password|database[_-]?password)\b\s*[:=]\s*["']([^"'\n\r\s]{20,128})["']/gi,
		secretGroup: 1,
		minEntropy: 3.6,
	},
];

/** Compute Shannon entropy (bits per character) of a string. */
export function shannonEntropy(value: string): number {
	if (!value) return 0;
	const counts = new Map<string, number>();
	for (const ch of value) {
		counts.set(ch, (counts.get(ch) ?? 0) + 1);
	}
	let entropy = 0;
	const len = value.length;
	for (const count of counts.values()) {
		const p = count / len;
		entropy -= p * Math.log2(p);
	}
	return entropy;
}

/** Detect obvious placeholder/fixture/template values that shouldn't raise alerts. */
export function isPlaceholderSecret(value: string): boolean {
	if (!value) return true;
	if (PLACEHOLDER_RE.test(value)) return true;
	if (TEMPLATE_EXPR_RE.test(value)) return true;
	// Uniform or near-uniform repeated character runs (e.g. AAAAAAAAAAAA)
	if (new Set(value).size <= 4) return true;
	return false;
}

/** Mask a detected secret so raw credentials never appear in logs, alerts, or SARIF exports. */
export function maskSecretPreview(secret: string): string {
	const singleLine = secret.replace(/\s+/g, " ").trim();
	if (singleLine.startsWith("-----BEGIN")) {
		const headerEnd = singleLine.indexOf("-----", 5);
		return headerEnd !== -1 ? `${singleLine.slice(0, headerEnd + 5)} [REDACTED]` : "[REDACTED PRIVATE KEY]";
	}
	if (singleLine.length <= 10) return "[REDACTED]";
	return `${singleLine.slice(0, 6)}…${singleLine.slice(-4)} (${singleLine.length} chars)`;
}

function lineNumberAt(text: string, index: number): number {
	let line = 1;
	for (let i = 0; i < index && i < text.length; i++) {
		if (text.charCodeAt(i) === 10) line++;
	}
	return line;
}

/** Scan text (file write payload, edit diff, commit, or workspace file) for live secrets. */
export function inspectSecretsInText(text: string, file?: string): SecurityFinding[] {
	if (!text) return [];
	const findings: SecurityFinding[] = [];
	const seen = new Set<string>();

	for (const rule of SECRET_RULES) {
		rule.pattern.lastIndex = 0;
		let match: RegExpExecArray | null;
		while ((match = rule.pattern.exec(text)) !== null) {
			const fullMatch = match[0];
			const secretValue = rule.secretGroup !== undefined ? (match[rule.secretGroup] ?? fullMatch) : fullMatch;

			// For DB URIs, skip localhost/example hosts and obvious placeholder passwords
			if (rule.ruleId === "SHIELD-SEC-013") {
				const host = match[2] ?? "";
				if (
					/^(?:localhost|127\.0\.0\.1|0\.0\.0\.0|db|postgres|mysql|mongo|redis|example\.com)(?::\d+)?$/i.test(host)
				) {
					continue;
				}
				if (/^(?:pass|password|secret|root|admin|test|dev|postgres|mysql)$/i.test(secretValue)) {
					continue;
				}
			}

			if (isPlaceholderSecret(secretValue)) continue;
			if (rule.minEntropy !== undefined && shannonEntropy(secretValue) < rule.minEntropy) continue;

			const line = lineNumberAt(text, match.index);
			const key = `${rule.ruleId}:${line}:${secretValue.slice(0, 12)}`;
			if (seen.has(key)) continue;
			seen.add(key);

			findings.push({
				ruleId: rule.ruleId,
				category: "secret",
				severity: rule.severity,
				title: `Hardcoded secret detected: ${rule.title}`,
				description: `Live ${rule.title.toLowerCase()} detected in ${file ? `'${file}'` : "content"}.`,
				evidence: maskSecretPreview(secretValue),
				remediation:
					"Store secrets in environment variables or a secret manager rather than hardcoding them in code or commands.",
				blockAt: rule.blockAt,
				file,
				line,
				cwe: "CWE-798",
			});
		}
	}

	return findings;
}

/** Scrub live critical secrets from untrusted tool output before sending to an LLM provider. */
export function scrubSecretsFromText(text: string): {
	text: string;
	redactedCount: number;
	findings: SecurityFinding[];
} {
	if (!text) return { text, redactedCount: 0, findings: [] };
	const findings = inspectSecretsInText(text);
	if (findings.length === 0) return { text, redactedCount: 0, findings: [] };

	let scrubbed = text;
	let redactedCount = 0;

	for (const rule of SECRET_RULES) {
		if (rule.severity !== "critical") continue;
		rule.pattern.lastIndex = 0;
		scrubbed = scrubbed.replace(rule.pattern, match => {
			if (isPlaceholderSecret(match)) return match;
			redactedCount++;
			return `[FROSTY-REDACTED:${rule.ruleId}]`;
		});
	}

	return { text: scrubbed, redactedCount, findings };
}
