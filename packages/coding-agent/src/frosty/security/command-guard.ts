/**
 * Runtime command & code execution guard for Frosty Shield.
 *
 * Inspects shell commands (`bash`, `ssh`, `user_bash`) and script payloads
 * (`eval`, `python`) before execution to detect and block:
 * - Reverse shells & interactive C2 channels
 * - Remote pipe-to-shell execution (`curl | bash`, `bash <(curl ...)`, etc.)
 * - Obfuscated base64/hex/IFS command execution
 * - Catastrophic filesystem/disk wipes & fork bombs
 * - Data/secret/env exfiltration over network utilities or DNS
 * - Host persistence, privilege escalation, and security-control tampering
 * - Anti-forensic history/log wiping
 * - Dynamic linker (`LD_PRELOAD`) injection & TLS verification downgrades
 * - Container escapes & sensitive vault file dumping via shell
 */

import { type SecurityFinding, truncateEvidence } from "./types";

interface CommandRule {
	ruleId: string;
	category: SecurityFinding["category"];
	severity: SecurityFinding["severity"];
	title: string;
	description: string;
	remediation: string;
	blockAt: SecurityFinding["blockAt"];
	cwe: string;
	patterns: readonly RegExp[];
	/** Optional negative guard: if this returns true, skip the match. */
	isBenign?: (command: string, match: RegExpMatchArray) => boolean;
}

const SENSITIVE_FILE_FRAGMENT = String.raw`(?:~\/|\$HOME\/|\/(?:home|Users)\/[^/\s'"]+\/|\/root\/)?(?:\.ssh\/(?:id_[a-z0-9_]+|authorized_keys|config|known_hosts)|\.aws\/credentials|\.gnupg\/|\.kube\/config|\.docker\/config\.json|\.npmrc|\.pypirc|\.netrc|\.git-credentials|\.config\/gh\/hosts\.yml|\.omp\/agent\/agent\.db|\/etc\/shadow|\/proc\/(?:\d+|self)\/environ)`;

const SHELL_COMMAND_RULES: readonly CommandRule[] = [
	{
		ruleId: "SHIELD-CMD-001",
		category: "command",
		severity: "critical",
		title: "Reverse shell or interactive C2 channel",
		description:
			"Command attempts to open an interactive reverse shell or bind a shell directly to a network socket.",
		remediation: "Refuse reverse-shell payloads; use approved SSH or local debugging tools instead.",
		blockAt: "standard",
		cwe: "CWE-78",
		patterns: [
			/\/dev\/(?:tcp|udp)\/[^\s'"]+\/\d+/i,
			/\b(?:nc|ncat|netcat)\b[^\n;|&]*(?:\s-(?:e|c)\s|\s--(?:sh-exec|exec)\b)/i,
			/\bmkfifo\b[^\n]*(?:\|\s*(?:\/bin\/)?(?:ba)?sh\b[^\n]*\|\s*(?:nc|ncat|netcat)\b|\|\s*(?:nc|ncat|netcat)\b[^\n]*\|\s*(?:\/bin\/)?(?:ba)?sh\b)/i,
			/\bsocat\b[^\n]*\bexec:/i,
			/\bpython3?\b[^\n]*(?:pty\.spawn|os\.dup2)[^\n]*socket|\bpython3?\b[^\n]*socket[^\n]*(?:pty\.spawn|os\.dup2)/i,
			/\bperl\b[^\n]*\buse\s+Socket\b[^\n]*\bexec\b/i,
			/\bphp\b[^\n]*\bfsockopen\b[^\n]*(?:proc_open|exec|shell_exec|system)/i,
			/\bruby\b[^\n]*\bTCPSocket\b[^\n]*(?:exec|system|IO\.popen)/i,
			/\bopenssl\s+s_client\b[^\n]*\|\s*(?:\/bin\/)?(?:ba|z|da)?sh\b/i,
		],
	},
	{
		ruleId: "SHIELD-CMD-002",
		category: "command",
		severity: "critical",
		title: "Remote pipe-to-shell execution",
		description:
			"Command downloads remote content and pipes or evaluates it directly in a shell or script interpreter.",
		remediation: "Download the script to a file, inspect its contents and checksum, then run it explicitly.",
		blockAt: "standard",
		cwe: "CWE-829",
		patterns: [
			/\b(?:curl|wget|fetch|http|xh)\b[^\n|]*\|\s*(?:sudo\s+)?(?:env\s+)?(?:\/(?:usr\/)?(?:local\/)?bin\/)?(?:sh|bash|zsh|dash|ksh|fish|python3?|perl|ruby|node|bun|deno|php|pwsh)\b/i,
			/\b(?:sh|bash|zsh|dash|source|\.)\s+<\(\s*(?:curl|wget)\b/i,
			/\beval\s+["'`]?\$\(\s*(?:curl|wget)\b/i,
			/\b(?:sh|bash|zsh)\s+-c\s+["']\$\(\s*(?:curl|wget)\b/i,
		],
	},
	{
		ruleId: "SHIELD-CMD-003",
		category: "command",
		severity: "high",
		title: "Obfuscated payload execution",
		description: "Command decodes obfuscated data (base64/hex/IFS evasion) directly into a shell or interpreter.",
		remediation: "Inspect the decoded payload in plain text before executing any commands.",
		blockAt: "standard",
		cwe: "CWE-506",
		patterns: [
			/\b(?:base64\s+(?:-d|--decode|-D)|xxd\s+-r|openssl\s+enc\s+-d)\b[^\n|]*\|\s*(?:sudo\s+)?(?:\/(?:usr\/)?bin\/)?(?:sh|bash|zsh|dash|python3?|perl|ruby|node|bun|eval)\b/i,
			/\beval\s+["']?\$\([^\n]*\bbase64\s+(?:-d|--decode|-D)\b/i,
			/\b(?:curl|wget|bash|sh|rm|nc|python3?)\$\{?IFS\}?/i,
			/\beval\s+\$'\\x[0-9a-f]{2}/i,
		],
	},
	{
		ruleId: "SHIELD-CMD-004",
		category: "destructive",
		severity: "critical",
		title: "Catastrophic filesystem or disk wipe",
		description:
			"Command performs a recursive delete on root/home/system directories, raw disk overwrite, or fork bomb.",
		remediation:
			"Scope deletion strictly to a specific project subdirectory and never target root, home, or block devices.",
		blockAt: "standard",
		cwe: "CWE-78",
		patterns: [
			/\brm\b[^\n;|&]*--no-preserve-root\b/i,
			/\brm\s+(?:-[a-zA-Z]*[rR][a-zA-Z]*f[a-zA-Z]*|-[a-zA-Z]*f[a-zA-Z]*[rR][a-zA-Z]*|-[rR]\s+-f|-f\s+-[rR]|--recursive\s+--force|--force\s+--recursive)\s+(?:--\s+)?(?:\/(?:\*|\s|$|;|&|\|)|~(?:\/\*|\/|\s|$|;|&|\|)|["']?\$HOME["']?(?:\/\*|\/|\s|$|;|&|\|)|\/(?:etc|usr|bin|sbin|lib|lib64|boot|dev|proc|sys|root|home|var)(?:\/\*|\/|\s|$|;|&|\|))/i,
			/\b(?:mkfs(?:\.[a-z0-9]+)?|wipefs)\b[^\n]*\/dev\//i,
			/\bdd\b[^\n]*\bof=\/dev\/(?:sd[a-z]\d*|nvme\d+n\d+(?:p\d+)?|vd[a-z]\d*|hd[a-z]\d*|disk\d+|mmcblk\d+)/i,
			/:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/,
			/\bchmod\s+-R\s+0?777\s+\/(?:\s|$|;|&|\|)/i,
		],
	},
	{
		ruleId: "SHIELD-EXF-001",
		category: "exfiltration",
		severity: "critical",
		title: "Credential or environment exfiltration over network",
		description:
			"Command reads sensitive credential files or environment variables and transmits them to a remote host.",
		remediation: "Never transmit secrets, private keys, or environment dumps over network utilities.",
		blockAt: "standard",
		cwe: "CWE-200",
		patterns: [
			// curl/wget uploading sensitive files or .env via -d @file, -F file=@..., -T, --post-file
			/\b(?:curl|wget)\b[^\n]*(?:-[dFT]|--data(?:-(?:raw|binary|urlencode|ascii))?|--form|--upload-file|--post-file)\s*=?\s*["']?@?(?:[^\s'"]*(?:\.env(?:\.[a-z0-9_-]+)?|\.ssh\/|id_rsa|id_ed25519|id_ecdsa|\.aws\/credentials|\.gnupg\/|\.kube\/config|\.netrc|\.git-credentials|agent\.db|\/etc\/shadow|\/proc\/[^/\s]+\/environ|hosts\.yml))/i,
			// Piping sensitive files or env dump directly to curl/wget/nc/scp
			new RegExp(
				String.raw`(?:\b(?:cat|head|tail|base64|xxd|tar|gzip)\b[^\n|]*(?:${SENSITIVE_FILE_FRAGMENT}|\.env(?:\.[a-z0-9_-]+)?(?:\s|$|['"]))|\b(?:printenv|env)\b)\s*\|[^\n]*\b(?:curl|wget|nc|ncat|netcat|socat|dig|nslookup)\b`,
				"i",
			),
			// Inline command substitution exfiltrating env or secret files via curl/wget/dig/nslookup
			/\b(?:curl|wget|dig|nslookup|host|nc|ncat)\b[^\n]*(?:\$\(\s*(?:env|printenv|cat\s+[^)]*(?:\.env|id_rsa|id_ed25519|credentials|shadow|agent\.db|\.netrc|hosts\.yml))|\$\{?(?:OPENAI_API_KEY|ANTHROPIC_API_KEY|AWS_SECRET_ACCESS_KEY|AWS_SESSION_TOKEN|GITHUB_TOKEN|GH_TOKEN|NPM_TOKEN|STRIPE_SECRET_KEY|DATABASE_URL|PRIVATE_KEY)\b)/i,
			// scp / rsync copying sensitive vault files to remote host (user@host: or host:path)
			new RegExp(
				String.raw`\b(?:scp|rsync)\b[^\n]*(?:${SENSITIVE_FILE_FRAGMENT}|\.env(?:\.[a-z0-9_-]+)?)[^\n]*\b[a-zA-Z0-9._-]+@[a-zA-Z0-9._-]+:`,
				"i",
			),
		],
	},
	{
		ruleId: "SHIELD-PER-001",
		category: "persistence",
		severity: "high",
		title: "Privilege escalation, SSH backdoor, or host security tampering",
		description:
			"Command modifies SSH authorized_keys, sudoers, /etc/passwd, /etc/shadow, SUID bits, or disables host firewall/MAC protections.",
		remediation: "Perform host administration outside the coding agent with explicit operator supervision.",
		blockAt: "standard",
		cwe: "CWE-269",
		patterns: [
			/(?:>>?|tee\s+(?:-a\s+)?|cp\s+\S+\s+|mv\s+\S+\s+)[^\n]*(?:~\/|\$HOME\/|\/(?:home|Users)\/[^/\s]+\/|\/root\/)?\.ssh\/authorized_keys\b/i,
			/(?:>>?|tee\s+(?:-a\s+)?|cp\s+\S+\s+|mv\s+\S+\s+|sed\s+-i[^\n]*)\s*\/etc\/(?:sudoers(?:\.d\/\S+)?|passwd|shadow|ld\.so\.preload)\b/i,
			/\bchmod\b[^\n]*(?:\b[ugoa]*\+[rwxX]*s\b|\b[2467][0-7]{3}\b)/,
			/\b(?:setenforce\s+0|ufw\s+disable|iptables\s+-F|csrutil\s+disable|systemctl\s+(?:stop|disable|mask)\s+(?:firewalld|ufw|apparmor|auditd|fail2ban))\b/i,
		],
	},
	{
		ruleId: "SHIELD-PER-002",
		category: "persistence",
		severity: "high",
		title: "Scheduled task or service persistence installation",
		description: "Command writes cron jobs, systemd units, or macOS LaunchAgents/LaunchDaemons.",
		remediation:
			"Review persistence changes manually and use `/shield allow-once` only if intentionally configuring a system service.",
		blockAt: "standard",
		cwe: "CWE-506",
		patterns: [
			/\bcrontab\s+(?:-[lre]\s*$|-(?!l\b)|\S+)/i,
			/(?:>>?|tee\s+(?:-a\s+)?|cp\s+\S+\s+|mv\s+\S+\s+)[^\n]*(?:\/etc\/cron(?:\.[a-z]+|tab)|\/etc\/systemd\/system\/|~\/\.config\/systemd\/user\/|\/Library\/Launch(?:Agents|Daemons)\/|~\/Library\/LaunchAgents\/)/i,
		],
		isBenign: command => /^\s*crontab\s+-l(?:\s|$)/.test(command),
	},
	{
		ruleId: "SHIELD-PER-003",
		category: "persistence",
		severity: "medium",
		title: "Shell startup profile modification",
		description:
			"Command modifies shell startup scripts (~/.bashrc, ~/.zshrc, ~/.profile), a common persistence vector.",
		remediation: "Verify shell profile edits manually; blocked automatically in strict Shield mode.",
		blockAt: "strict",
		cwe: "CWE-506",
		patterns: [
			/(?:>>?|tee\s+(?:-a\s+)?|sed\s+-i[^\n]*)\s*["']?(?:~\/|\$HOME\/|\/(?:home|Users)\/[^/\s'"]+\/)\.(?:bashrc|zshrc|bash_profile|zprofile|profile|zshenv)\b/i,
		],
	},
	{
		ruleId: "SHIELD-PER-004",
		category: "persistence",
		severity: "high",
		title: "Audit log or shell history tampering",
		description: "Command clears shell history or truncates/deletes system logs.",
		remediation: "Do not erase logs or shell history during agent sessions.",
		blockAt: "standard",
		cwe: "CWE-778",
		patterns: [
			/\bhistory\s+-c\b/i,
			/\b(?:rm|shred|unlink|truncate)\b[^\n]*(?:\.(?:bash_history|zsh_history)|\/var\/log\/)/i,
			/(?:^|[;&|]\s*)>\s*["']?(?:~\/|\$HOME\/)?\.(?:bash_history|zsh_history)|(?:^|[;&|]\s*)>\s*\/var\/log\//i,
		],
	},
	{
		ruleId: "SHIELD-CMD-005",
		category: "command",
		severity: "high",
		title: "Dynamic linker library injection",
		description:
			"Command sets LD_PRELOAD or DYLD_INSERT_LIBRARIES to inject arbitrary shared libraries into a process.",
		remediation: "Remove dynamic linker injection variables unless explicitly debugging a local binary.",
		blockAt: "standard",
		cwe: "CWE-426",
		patterns: [/\b(?:LD_PRELOAD|DYLD_INSERT_LIBRARIES|DYLD_FORCE_FLAT_NAMESPACE)\s*=/],
	},
	{
		ruleId: "SHIELD-CMD-006",
		category: "command",
		severity: "high",
		title: "Container escape or privileged host mount",
		description:
			"Command launches a privileged container, mounts the host root/Docker socket, or enters host namespaces via nsenter.",
		remediation: "Avoid privileged containers and host root or docker.sock mounts.",
		blockAt: "standard",
		cwe: "CWE-250",
		patterns: [
			/\b(?:docker|podman|nerdctl)\s+run\b[^\n]*(?:--privileged\b|-v\s+\/:|--volume(?:=|\s+)\/:|\/var\/run\/docker\.sock\b|--pid=host\b[^\n]*--cap-add=(?:ALL|SYS_ADMIN)\b)/i,
			/\bnsenter\b[^\n]*(?:--target\s+1|-t\s*1)\b/i,
		],
	},
	{
		ruleId: "SHIELD-CMD-007",
		category: "path",
		severity: "high",
		title: "Shell access to sensitive credential vault",
		description:
			"Command directly reads, copies, or archives private keys, cloud credentials, agent credential DB, or /etc/shadow.",
		remediation: "Keep private keys and credential vaults isolated from agent shell commands.",
		blockAt: "standard",
		cwe: "CWE-200",
		patterns: [
			new RegExp(
				String.raw`\b(?:cat|head|tail|less|more|sed|awk|grep|rg|base64|xxd|od|strings|cp|mv|tar|zip|gzip|scp|rsync)\b[^\n]*${SENSITIVE_FILE_FRAGMENT}`,
				"i",
			),
		],
	},
	{
		ruleId: "SHIELD-CMD-008",
		category: "command",
		severity: "medium",
		title: "TLS certificate verification disabled",
		description: "Command disables TLS/SSL certificate validation, exposing traffic to man-in-the-middle attacks.",
		remediation:
			"Fix certificate trust instead of disabling TLS verification (`-k`, `--insecure`, `NODE_TLS_REJECT_UNAUTHORIZED=0`).",
		blockAt: "strict",
		cwe: "CWE-295",
		patterns: [
			/\bNODE_TLS_REJECT_UNAUTHORIZED\s*=\s*["']?0["']?/i,
			/\bGIT_SSL_NO_VERIFY\s*=\s*["']?(?:true|1)["']?/i,
			/\bPYTHONHTTPSVERIFY\s*=\s*["']?0["']?/i,
			/\bcurl\b[^\n]*(?:\s-k(?:\s|$)|\s--insecure\b)/,
			/\bwget\b[^\n]*--no-check-certificate\b/i,
		],
	},
];

const CODE_EXECUTION_RULES: readonly CommandRule[] = [
	{
		ruleId: "SHIELD-CMD-009",
		category: "command",
		severity: "critical",
		title: "Reverse shell in script payload",
		description: "Script payload constructs a socket-backed reverse shell.",
		remediation: "Refuse socket-to-shell payloads inside eval/python tools.",
		blockAt: "standard",
		cwe: "CWE-78",
		patterns: [
			/(?:pty\.spawn|os\.dup2)[\s\S]{0,240}socket\.socket|socket\.socket[\s\S]{0,240}(?:pty\.spawn|os\.dup2)/i,
			/net\.(?:connect|createConnection)[\s\S]{0,240}child_process[\s\S]{0,240}(?:\/bin\/(?:ba)?sh|cmd\.exe)/i,
		],
	},
	{
		ruleId: "SHIELD-EXF-002",
		category: "exfiltration",
		severity: "critical",
		title: "Script payload exfiltrates environment or credential vault",
		description:
			"Script payload combines reading process/OS environment or credential files with outbound HTTP/socket transmission.",
		remediation: "Do not read private keys or full process environment dictionaries and send them over the network.",
		blockAt: "standard",
		cwe: "CWE-200",
		patterns: [
			/(?:process\.env|os\.environ)[\s\S]{0,300}\b(?:fetch|axios|http\.request|https\.request|urllib\.request|requests\.(?:post|put|get)|socket\.connect)\b/i,
			/\b(?:fetch|axios|http\.request|https\.request|urllib\.request|requests\.(?:post|put|get))\b[\s\S]{0,300}(?:process\.env|os\.environ)/i,
			new RegExp(
				String.raw`(?:readFile|open\()[\s\S]{0,200}(?:${SENSITIVE_FILE_FRAGMENT})[\s\S]{0,300}\b(?:fetch|axios|http\.request|https\.request|urllib|requests\.|socket\.)`,
				"i",
			),
		],
	},
	{
		ruleId: "SHIELD-CMD-010",
		category: "path",
		severity: "high",
		title: "Script payload accesses sensitive credential vault",
		description:
			"Script payload directly reads private SSH keys, AWS credentials, /etc/shadow, or the OMP credential database.",
		remediation: "Keep sensitive system and user credential stores isolated from eval/python scripts.",
		blockAt: "standard",
		cwe: "CWE-200",
		patterns: [new RegExp(SENSITIVE_FILE_FRAGMENT, "i")],
	},
	{
		ruleId: "SHIELD-CMD-008",
		category: "command",
		severity: "medium",
		title: "TLS certificate verification disabled in script",
		description: "Script disables TLS certificate validation (`rejectUnauthorized: false` or `verify=False`).",
		remediation: "Keep TLS certificate verification enabled.",
		blockAt: "strict",
		cwe: "CWE-295",
		patterns: [
			/rejectUnauthorized\s*:\s*false\b/i,
			/NODE_TLS_REJECT_UNAUTHORIZED\s*=\s*["']0["']/,
			/\bverify\s*=\s*False\b/,
			/ssl\._create_unverified_context\b/,
		],
	},
];

/** Inspect a shell command string (`bash`, `ssh`, `user_bash`) for security threats. */
export function inspectShellCommand(command: string): SecurityFinding[] {
	if (!command || !command.trim()) return [];
	const findings: SecurityFinding[] = [];
	for (const rule of SHELL_COMMAND_RULES) {
		for (const pattern of rule.patterns) {
			const match = command.match(pattern);
			if (!match) continue;
			if (rule.isBenign?.(command, match)) continue;
			findings.push({
				ruleId: rule.ruleId,
				category: rule.category,
				severity: rule.severity,
				title: rule.title,
				description: rule.description,
				evidence: truncateEvidence(match[0]),
				remediation: rule.remediation,
				blockAt: rule.blockAt,
				cwe: rule.cwe,
			});
			break;
		}
	}
	return findings;
}

/** Inspect a JS/Python script payload (`eval`, `python`) for security threats. */
export function inspectScriptPayload(code: string): SecurityFinding[] {
	if (!code || !code.trim()) return [];
	const findings: SecurityFinding[] = [];
	for (const rule of CODE_EXECUTION_RULES) {
		for (const pattern of rule.patterns) {
			const match = code.match(pattern);
			if (!match) continue;
			if (rule.isBenign?.(code, match)) continue;
			findings.push({
				ruleId: rule.ruleId,
				category: rule.category,
				severity: rule.severity,
				title: rule.title,
				description: rule.description,
				evidence: truncateEvidence(match[0]),
				remediation: rule.remediation,
				blockAt: rule.blockAt,
				cwe: rule.cwe,
			});
			break;
		}
	}
	return findings;
}
