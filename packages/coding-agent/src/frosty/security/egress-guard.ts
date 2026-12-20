/**
 * Network egress, SSRF/cloud-metadata, and supply-chain package guard for Frosty Shield.
 *
 * Defends `fetch`, `web_search`, `browser`, and `bash` tool calls against:
 * - Cloud metadata SSRF (`169.254.169.254`, `169.254.170.2`, `metadata.google.internal`, `fd00:ec2::254`)
 *   including decimal, hex, octal, shortened IPv4, and IPv4-mapped IPv6 bypasses
 * - Private-network / loopback SSRF (strict mode unless allowlisted)
 * - Out-of-band exfiltration & OAST sinks (`webhook.site`, `interact.sh`, `oast.*`, `pipedream.net`, etc.)
 * - Operator domain allowlists & denylists (`FROSTY_EGRESS_ALLOW`, `FROSTY_EGRESS_DENY`, `/shield egress`)
 * - Package-manager supply-chain typosquatting (Damerau-Levenshtein distance 1 against top critical packages)
 * - Dependency-confusion & untrusted-index flags (`--extra-index-url`, `--trusted-host`, plaintext HTTP tarballs)
 */

import { type SecurityFinding, type ShieldConfig, truncateEvidence } from "./types";

const CLOUD_METADATA_HOSTS = new Set([
	"metadata.google.internal",
	"metadata.goog",
	"metadata.azure.internal",
	"metadata.tencentyun.com",
	"instance-data",
	"instance-data.ec2.internal",
]);

const EXFIL_SINK_DOMAINS = [
	"webhook.site",
	"requestbin.com",
	"requestbin.net",
	"pipedream.net",
	"interact.sh",
	"oast.pro",
	"oast.live",
	"oast.site",
	"oast.online",
	"oast.fun",
	"oast.me",
	"burpcollaborator.net",
	"canarytokens.com",
	"dnslog.cn",
	"ceye.io",
	"transfer.sh",
	"ngrok.io",
	"ngrok-free.app",
	"serveo.net",
	"localtunnel.me",
] as const;

const BINARY_OR_SCRIPT_EXT_RE =
	/\.(?:sh|bash|zsh|ps1|exe|msi|dmg|pkg|deb|rpm|appimage|tar\.gz|tgz|zip|whl|so|dylib|dll)(?:$|[?#])/i;

const POPULAR_NPM_PACKAGES = [
	"lodash",
	"express",
	"react",
	"react-dom",
	"axios",
	"typescript",
	"webpack",
	"eslint",
	"prettier",
	"chalk",
	"commander",
	"dotenv",
	"jsonwebtoken",
	"mongoose",
	"sequelize",
	"prisma",
	"zod",
	"next",
	"vite",
	"vitest",
	"tailwindcss",
	"dayjs",
	"moment",
	"uuid",
	"inquirer",
	"yargs",
	"semver",
	"ws",
	"undici",
	"fastify",
	"hono",
] as const;

const POPULAR_PYPI_PACKAGES = [
	"requests",
	"urllib3",
	"cryptography",
	"paramiko",
	"pyyaml",
	"numpy",
	"pandas",
	"scipy",
	"torch",
	"tensorflow",
	"fastapi",
	"django",
	"flask",
	"boto3",
	"botocore",
	"pydantic",
	"openai",
	"anthropic",
	"colorama",
	"beautifulsoup4",
	"pillow",
	"sqlalchemy",
	"httpx",
	"aiohttp",
	"pytest",
	"celery",
	"psycopg2",
	"uvicorn",
	"starlette",
	"jinja2",
] as const;

/** Parse a single IPv4 part supporting decimal, 0x hex, and leading-0 octal encodings. */
function parseIpv4Part(part: string): number | null {
	if (!part) return null;
	if (/^0x[0-9a-f]+$/i.test(part)) return Number.parseInt(part.slice(2), 16);
	if (/^0[0-7]+$/.test(part)) return Number.parseInt(part, 8);
	if (/^\d+$/.test(part)) return Number.parseInt(part, 10);
	return null;
}

/**
 * Normalize dotted/octal/hex/integer IPv4 and IPv4-mapped IPv6 hostnames into a
 * canonical 32-bit unsigned integer so SSRF bypass encodings cannot slip past.
 */
export function parseHostToIpv4Int(rawHost: string): number | null {
	let host = rawHost.trim().toLowerCase();
	if (host.startsWith("[") && host.endsWith("]")) {
		host = host.slice(1, -1);
	}
	// IPv4-mapped IPv6: ::ffff:169.254.169.254 or ::ffff:a9fe:a9fe or 0:0:0:0:0:ffff:...
	const v4MappedDotted = host.match(/^(?:::ffff:|0:0:0:0:0:ffff:)(\d+\.\d+\.\d+\.\d+)$/i);
	if (v4MappedDotted) {
		host = v4MappedDotted[1]!;
	} else {
		const v4MappedHex = host.match(/^(?:::ffff:|0:0:0:0:0:ffff:)([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i);
		if (v4MappedHex) {
			const hi = Number.parseInt(v4MappedHex[1]!, 16);
			const lo = Number.parseInt(v4MappedHex[2]!, 16);
			return ((hi << 16) | lo) >>> 0;
		}
	}

	const parts = host.split(".");
	if (parts.length < 1 || parts.length > 4) return null;
	const nums: number[] = [];
	for (const part of parts) {
		const val = parseIpv4Part(part);
		if (val === null || !Number.isFinite(val) || val < 0) return null;
		nums.push(val);
	}

	if (nums.length === 1) {
		// Single 32-bit integer (e.g. 2852039166 or 0xa9fea9fe)
		if (nums[0]! > 0xffffffff) return null;
		return nums[0]! >>> 0;
	}
	if (nums.length === 2) {
		if (nums[0]! > 0xff || nums[1]! > 0xffffff) return null;
		return ((nums[0]! << 24) | nums[1]!) >>> 0;
	}
	if (nums.length === 3) {
		if (nums[0]! > 0xff || nums[1]! > 0xff || nums[2]! > 0xffff) return null;
		return ((nums[0]! << 24) | (nums[1]! << 16) | nums[2]!) >>> 0;
	}
	if (nums[0]! > 0xff || nums[1]! > 0xff || nums[2]! > 0xff || nums[3]! > 0xff) return null;
	return ((nums[0]! << 24) | (nums[1]! << 16) | (nums[2]! << 8) | nums[3]!) >>> 0;
}

export function ipv4IntToString(ip: number): string {
	return `${(ip >>> 24) & 0xff}.${(ip >>> 16) & 0xff}.${(ip >>> 8) & 0xff}.${ip & 0xff}`;
}

function classifyIpAddress(rawHost: string): "metadata" | "private" | "public-ip" | "hostname" {
	const stripped = rawHost
		.trim()
		.toLowerCase()
		.replace(/^\[|\]$/g, "");
	if (CLOUD_METADATA_HOSTS.has(stripped)) return "metadata";
	if (stripped === "fd00:ec2::254") return "metadata";
	if (stripped === "localhost" || stripped.endsWith(".localhost") || stripped === "::1" || stripped === "::") {
		return "private";
	}

	const ipv4 = parseHostToIpv4Int(rawHost);
	if (ipv4 !== null) {
		const a = (ipv4 >>> 24) & 0xff;
		const b = (ipv4 >>> 16) & 0xff;
		const c = (ipv4 >>> 8) & 0xff;
		const d = ipv4 & 0xff;
		// AWS/GCP/Azure/ECS/Alibaba metadata endpoints
		if (
			(a === 169 && b === 254 && ((c === 169 && d === 254) || (c === 170 && d === 2))) ||
			(a === 100 && b === 100 && c === 100 && d === 200)
		) {
			return "metadata";
		}
		// Loopback, RFC1918, link-local, 0.0.0.0/8, CGNAT
		if (
			a === 0 ||
			a === 10 ||
			a === 127 ||
			(a === 169 && b === 254) ||
			(a === 172 && b >= 16 && b <= 31) ||
			(a === 192 && b === 168) ||
			(a === 100 && b >= 64 && b <= 127)
		) {
			return "private";
		}
		return "public-ip";
	}

	// Non-mapped IPv6 ULA/link-local
	if (stripped.includes(":")) {
		if (/^(?:fc|fd|fe8|fe9|fea|feb)/i.test(stripped)) return "private";
		return "public-ip";
	}

	return "hostname";
}

function matchesDomain(host: string, pattern: string): boolean {
	const h = host.toLowerCase().replace(/^\[|\]$/g, "");
	const p = pattern.toLowerCase().replace(/^\*\./, "");
	return h === p || h.endsWith(`.${p}`);
}

/** Extract HTTP/HTTPS/FTP URLs from freeform text or shell commands. */
export function extractUrlsFromText(text: string): string[] {
	if (!text) return [];
	const matches = text.match(/https?:\/\/[^\s"'<>|;&`)]+/gi);
	if (!matches) return [];
	return Array.from(new Set(matches.map(u => u.replace(/[.,;:]+$/, ""))));
}

/** Inspect a single URL against SSRF, metadata, exfiltration sink, and egress allow/deny policy. */
export function inspectUrlEgress(rawUrl: string, config?: ShieldConfig): SecurityFinding[] {
	if (!rawUrl || !rawUrl.trim()) return [];
	let parsed: URL;
	try {
		parsed = new URL(rawUrl.trim());
	} catch {
		return [];
	}

	const host = parsed.hostname.toLowerCase();
	if (!host) return [];

	const findings: SecurityFinding[] = [];
	const isAllowlisted = (config?.allowedDomains ?? []).some(domain => matchesDomain(host, domain));
	const isDenylisted = (config?.deniedDomains ?? []).some(domain => matchesDomain(host, domain));

	const ipClass = classifyIpAddress(host);
	const resolvedIpv4 = parseHostToIpv4Int(host);
	const canonicalHost = resolvedIpv4 !== null ? `${host} (${ipv4IntToString(resolvedIpv4)})` : host;

	// 1. Cloud metadata SSRF (always critical & standard-blocking, even via octal/hex/decimal/IPv6 bypass)
	if (ipClass === "metadata" && !isAllowlisted) {
		findings.push({
			ruleId: "SHIELD-SSRF-001",
			category: "ssrf",
			severity: "critical",
			title: "Cloud instance metadata SSRF attempt",
			description: `URL targets cloud metadata service '${canonicalHost}', which exposes IAM/cloud credentials.`,
			evidence: truncateEvidence(rawUrl),
			remediation:
				"Block all agent requests to cloud metadata endpoints (169.254.169.254, metadata.google.internal, etc.).",
			blockAt: "standard",
			cwe: "CWE-918",
		});
		return findings;
	}

	// 2. Operator denylist
	if (isDenylisted) {
		findings.push({
			ruleId: "SHIELD-EGR-002",
			category: "egress",
			severity: "high",
			title: "Request to denylisted egress domain",
			description: `Host '${host}' matches the operator's Frosty Shield egress denylist.`,
			evidence: truncateEvidence(rawUrl),
			remediation: "Remove the domain from the denylist via `/shield egress allow <domain>` only if trusted.",
			blockAt: "standard",
			cwe: "CWE-918",
		});
	}

	// 3. Known OAST / webhook / exfiltration sinks
	if (!isAllowlisted && EXFIL_SINK_DOMAINS.some(sink => matchesDomain(host, sink))) {
		findings.push({
			ruleId: "SHIELD-EGR-001",
			category: "exfiltration",
			severity: "high",
			title: "Request to known exfiltration or OAST sink domain",
			description: `Host '${host}' is a public webhook/OAST/tunnel service frequently abused for data exfiltration.`,
			evidence: truncateEvidence(rawUrl),
			remediation: "Avoid sending workspace data to temporary webhook/OAST hosts; allowlist explicitly if testing.",
			blockAt: "standard",
			cwe: "CWE-200",
		});
	}

	// 4. Operator allowlist enforcement (when non-empty)
	if (config && config.allowedDomains.length > 0 && !isAllowlisted) {
		findings.push({
			ruleId: "SHIELD-EGR-003",
			category: "egress",
			severity: "high",
			title: "Domain outside configured egress allowlist",
			description: `Host '${host}' is not on the session's egress allowlist (${config.allowedDomains.join(", ")}).`,
			evidence: truncateEvidence(rawUrl),
			remediation: "Add trusted hosts with `/shield egress allow <domain>` or clear the allowlist.",
			blockAt: "standard",
			cwe: "CWE-918",
		});
	}

	// 5. Private network / loopback SSRF (strict mode unless allowlisted)
	if (ipClass === "private" && !isAllowlisted) {
		findings.push({
			ruleId: "SHIELD-SSRF-002",
			category: "ssrf",
			severity: "medium",
			title: "Private network or loopback egress target",
			description: `URL targets private/loopback address '${canonicalHost}'.`,
			evidence: truncateEvidence(rawUrl),
			remediation: "Allowlist local dev hosts via `/shield egress allow localhost` when running in strict mode.",
			blockAt: "strict",
			cwe: "CWE-918",
		});
	}

	// 6. Plaintext HTTP binary/script download or raw public IP
	if (parsed.protocol === "http:" && BINARY_OR_SCRIPT_EXT_RE.test(parsed.pathname) && !isAllowlisted) {
		findings.push({
			ruleId: "SHIELD-EGR-004",
			category: "egress",
			severity: "medium",
			title: "Unencrypted HTTP binary or script download",
			description: `URL downloads executable/archive content over plaintext HTTP from '${host}'.`,
			evidence: truncateEvidence(rawUrl),
			remediation: "Use HTTPS and verify cryptographic checksums for downloaded scripts and archives.",
			blockAt: "strict",
			cwe: "CWE-319",
		});
	}

	return findings;
}

/** Damerau-Levenshtein edit distance (treats adjacent transpositions as 1 edit). */
export function damerauLevenshtein(a: string, b: string): number {
	const m = a.length;
	const n = b.length;
	if (m === 0) return n;
	if (n === 0) return m;
	const d: number[][] = Array.from({ length: m + 1 }, () => Array.from({ length: n + 1 }, () => 0));
	for (let i = 0; i <= m; i++) d[i]![0] = i;
	for (let j = 0; j <= n; j++) d[0]![j] = j;
	for (let i = 1; i <= m; i++) {
		for (let j = 1; j <= n; j++) {
			const cost = a[i - 1] === b[j - 1] ? 0 : 1;
			let best = Math.min(d[i - 1]![j]! + 1, d[i]![j - 1]! + 1, d[i - 1]![j - 1]! + cost);
			if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
				best = Math.min(best, d[i - 2]![j - 2]! + cost);
			}
			d[i]![j] = best;
		}
	}
	return d[m]![n]!;
}

/** Check if a package name is a distance-1 typosquat of a popular registry package. */
export function findTyposquatTarget(pkgName: string, ecosystem: "npm" | "pypi"): string | undefined {
	const cleaned = pkgName
		.trim()
		.toLowerCase()
		.replace(/[@=<>!~[\]].*$/, "");
	if (!cleaned || cleaned.length < 4 || cleaned.startsWith("@") || cleaned.includes("/") || cleaned.includes(":")) {
		return undefined;
	}
	const catalog = ecosystem === "npm" ? POPULAR_NPM_PACKAGES : POPULAR_PYPI_PACKAGES;
	if ((catalog as readonly string[]).includes(cleaned)) return undefined;
	for (const canonical of catalog) {
		if (Math.abs(cleaned.length - canonical.length) > 1) continue;
		if (damerauLevenshtein(cleaned, canonical) === 1) {
			return canonical;
		}
	}
	return undefined;
}

/** Inspect package-manager commands for supply-chain typosquatting and unsafe registry flags. */
export function inspectSupplyChainCommand(command: string): SecurityFinding[] {
	if (!command || !command.trim()) return [];
	const findings: SecurityFinding[] = [];

	// 1. Dependency confusion / unsafe index flags
	if (/\b(?:pip3?|uv)\b[^\n]*(?:--extra-index-url|--trusted-host|--index-url\s+http:\/\/)/i.test(command)) {
		findings.push({
			ruleId: "SHIELD-SUP-002",
			category: "supply-chain",
			severity: "high",
			title: "Unsafe Python package index flag (dependency confusion risk)",
			description:
				"Package installation uses `--extra-index-url`, `--trusted-host`, or plaintext HTTP `--index-url`.",
			evidence: truncateEvidence(command),
			remediation:
				"Prefer pinned hashes and a single trusted HTTPS index instead of `--extra-index-url` or `--trusted-host`.",
			blockAt: "strict",
			cwe: "CWE-427",
		});
	}

	if (
		/\b(?:npm|bun|pnpm|yarn)\s+(?:i|install|add)\b[^\n]*(?:--registry\s+http:\/\/|https?:\/\/[^\s]+\.(?:tgz|tar\.gz))/i.test(
			command,
		)
	) {
		findings.push({
			ruleId: "SHIELD-SUP-002",
			category: "supply-chain",
			severity: "high",
			title: "Direct remote tarball or plaintext registry package install",
			description: "JavaScript package manager installs directly from a remote tarball URL or unencrypted registry.",
			evidence: truncateEvidence(command),
			remediation: "Install version-pinned packages from a verified HTTPS registry with lockfile integrity.",
			blockAt: "strict",
			cwe: "CWE-829",
		});
	}

	// 2. Package typosquatting inspection
	const npmMatch = command.match(/\b(?:npm|bun|pnpm|yarn)\s+(?:install|i|add)\s+([^\n;|&]+)/i);
	if (npmMatch?.[1]) {
		const tokens = npmMatch[1]
			.split(/\s+/)
			.filter(t => t && !t.startsWith("-") && !t.startsWith(".") && !t.includes("://"));
		for (const token of tokens) {
			const stripped = token.replace(/^["']|["']$/g, "");
			const target = findTyposquatTarget(stripped, "npm");
			if (target) {
				findings.push({
					ruleId: "SHIELD-SUP-001",
					category: "supply-chain",
					severity: "high",
					title: `Potential npm package typosquat: '${stripped}' (did you mean '${target}'?)`,
					description: `Package '${stripped}' is 1 edit away from popular npm package '${target}', a common supply-chain attack vector.`,
					evidence: `${stripped} ≈ ${target}`,
					remediation: `Verify spelling carefully before installing. Did you intend '${target}'?`,
					blockAt: "standard",
					cwe: "CWE-829",
				});
			}
		}
	}

	const pipMatch = command.match(/\b(?:pip3?|uv\s+pip|uv)\s+(?:install|add)\s+([^\n;|&]+)/i);
	if (pipMatch?.[1]) {
		const rawTokens = pipMatch[1].split(/\s+/);
		let skipNext = false;
		for (const raw of rawTokens) {
			if (skipNext) {
				skipNext = false;
				continue;
			}
			if (
				raw === "-r" ||
				raw === "-c" ||
				raw === "-e" ||
				raw === "-i" ||
				raw === "--requirement" ||
				raw === "--index-url" ||
				raw === "--extra-index-url"
			) {
				skipNext = true;
				continue;
			}
			if (!raw || raw.startsWith("-") || raw.startsWith(".") || raw.includes("://") || raw.includes("/")) continue;
			const stripped = raw.replace(/^["']|["']$/g, "");
			const target = findTyposquatTarget(stripped, "pypi");
			if (target) {
				findings.push({
					ruleId: "SHIELD-SUP-001",
					category: "supply-chain",
					severity: "high",
					title: `Potential PyPI package typosquat: '${stripped}' (did you mean '${target}'?)`,
					description: `Package '${stripped}' is 1 edit away from popular Python package '${target}', a common supply-chain attack vector.`,
					evidence: `${stripped} ≈ ${target}`,
					remediation: `Verify spelling carefully before installing. Did you intend '${target}'?`,
					blockAt: "standard",
					cwe: "CWE-829",
				});
			}
		}
	}

	return findings;
}
