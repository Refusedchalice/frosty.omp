/**
 * Unified Frosty Shield runtime evaluation engine and barrel exports.
 *
 * Coordinates all defensive security guards across `tool_call` and `tool_result`
 * events for both the main coding agent and spawned subagents.
 */

import type { UserContentBlock } from "@oh-my-pi/pi-ai";
import type { ToolCallEvent, ToolInfo } from "../../extensibility/extensions";
import { SecurityAuditLedger } from "./audit-log";
import { inspectScriptPayload, inspectShellCommand } from "./command-guard";
import { extractUrlsFromText, inspectSupplyChainCommand, inspectUrlEgress } from "./egress-guard";
import { sanitizeUntrustedToolOutput } from "./injection-guard";
import { McpIntegrityMonitor, type McpToolMetadata } from "./mcp-guard";
import { inspectPathAccess } from "./path-guard";
import { scanWorkspaceSecurity } from "./scanner";
import { inspectSecretsInText, scrubSecretsFromText } from "./secret-guard";
import {
	createDefaultShieldConfig,
	filterAndSortFindings,
	type SecurityFinding,
	type ShieldConfig,
	shouldBlockFinding,
} from "./types";

export * from "./audit-log";
export * from "./command-guard";
export * from "./egress-guard";
export * from "./injection-guard";
export * from "./mcp-guard";
export * from "./path-guard";
export * from "./posture";
export * from "./scanner";
export * from "./secret-guard";
export * from "./types";

export interface ToolCallSecurityResult {
	findings: SecurityFinding[];
	blockingFindings: SecurityFinding[];
}

export interface ToolResultSecurityResult {
	findings: SecurityFinding[];
	modified: boolean;
	content?: UserContentBlock[];
	additionalContext?: string;
}

export interface SharedShieldRuntime {
	config: ShieldConfig;
	ledger: SecurityAuditLedger;
	mcpMonitor: McpIntegrityMonitor;
}

let sharedRuntime: SharedShieldRuntime | undefined;

/** Retrieve or initialize the process-shared Shield runtime inherited by subagents. */
export function getSharedShieldRuntime(env: NodeJS.ProcessEnv = process.env): SharedShieldRuntime {
	if (!sharedRuntime) {
		const config = createDefaultShieldConfig(env);
		sharedRuntime = {
			config,
			ledger: new SecurityAuditLedger(config.auditLogPath),
			mcpMonitor: new McpIntegrityMonitor(),
		};
	}
	return sharedRuntime;
}

/** Reset the shared runtime (intended for deterministic tests). */
export function resetSharedShieldRuntime(): void {
	sharedRuntime = undefined;
}

function asNonEmptyString(value: unknown): string | undefined {
	return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

function collectUrlStrings(obj: unknown, out: string[], depth = 0): void {
	if (!obj || depth > 4) return;
	if (typeof obj === "string") {
		if (/^https?:\/\//i.test(obj.trim())) out.push(obj.trim());
		return;
	}
	if (Array.isArray(obj)) {
		for (const item of obj) collectUrlStrings(item, out, depth + 1);
		return;
	}
	if (typeof obj === "object") {
		for (const [key, value] of Object.entries(obj as Record<string, unknown>)) {
			if (/(?:url|uri|href|endpoint|host|target|src)/i.test(key)) {
				collectUrlStrings(value, out, depth + 1);
			}
		}
	}
}

function collectEditPayloadText(input: Record<string, unknown>): string[] {
	const chunks: string[] = [];
	for (const key of ["content", "text", "newText", "new_text", "new_str", "replacement", "diff", "patch"]) {
		const str = asNonEmptyString(input[key]);
		if (str) chunks.push(str);
	}
	if (Array.isArray(input.edits)) {
		for (const edit of input.edits) {
			if (!edit || typeof edit !== "object") continue;
			const rec = edit as Record<string, unknown>;
			for (const key of ["newText", "new_text", "replacement", "content", "text", "dst"]) {
				const str = asNonEmptyString(rec[key]);
				if (str) chunks.push(str);
			}
			if (Array.isArray(rec.lines)) {
				chunks.push(rec.lines.filter((l): l is string => typeof l === "string").join("\n"));
			}
		}
	}
	return chunks;
}

const GIT_COMMIT_OR_PUSH_RE = /(?:^|[;&|]\s*)git(?:\s+-C\s+\S+)*\s+(?:commit|push)\b(?![^\n;|&]*--dry-run)/i;

/**
 * Evaluate a `tool_call` event across command, path, workspace, secret-leak,
 * staged-git-secret, MCP poisoning/rug-pull, SSRF/egress, and supply-chain guards.
 */
export function evaluateToolCallSecurity(
	event: Pick<ToolCallEvent, "toolName" | "input">,
	options: {
		cwd: string;
		config: ShieldConfig;
		homeDir?: string;
		allTools?: readonly (ToolInfo | McpToolMetadata)[];
		mcpMonitor?: McpIntegrityMonitor;
	},
): ToolCallSecurityResult {
	const { config, cwd, homeDir, allTools, mcpMonitor } = options;
	if (config.mode === "off") {
		return { findings: [], blockingFindings: [] };
	}

	const rawFindings: SecurityFinding[] = [];
	const toolName = event.toolName;
	const input = (event.input ?? {}) as Record<string, unknown>;

	if (toolName === "bash" || toolName === "ssh") {
		const command = asNonEmptyString(input.command) ?? asNonEmptyString(input.cmd) ?? "";
		if (command) {
			rawFindings.push(...inspectShellCommand(command));
			rawFindings.push(...inspectSupplyChainCommand(command));
			for (const url of extractUrlsFromText(command)) {
				rawFindings.push(...inspectUrlEgress(url, config));
			}
			rawFindings.push(...inspectSecretsInText(command));
			// Automatic staged-secret pre-flight check before git commit / git push
			if (toolName === "bash" && GIT_COMMIT_OR_PUSH_RE.test(command)) {
				const stagedScan = scanWorkspaceSecurity({ cwd, stagedOnly: true, maxFiles: 100 });
				const criticalSecrets = stagedScan.findings.filter(
					f => f.category === "secret" && f.severity === "critical",
				);
				for (const sec of criticalSecrets) {
					rawFindings.push({
						ruleId: "SHIELD-GIT-001",
						category: "secret",
						severity: "critical",
						title: `Staged live secret blocks git commit/push (${sec.file ?? "staged file"}${sec.line ? `:${sec.line}` : ""})`,
						description: `${sec.title} found in staged git changes before commit/push.`,
						evidence: sec.evidence,
						remediation:
							"Remove the live secret from staged files, rotate it if exposed, and re-stage before committing.",
						blockAt: "standard",
						file: sec.file,
						line: sec.line,
						cwe: "CWE-798",
					});
				}
			}
		}
	} else if (toolName === "eval" || toolName === "python") {
		const code =
			asNonEmptyString(input.code) ?? asNonEmptyString(input.script) ?? asNonEmptyString(input.source) ?? "";
		if (code) {
			rawFindings.push(...inspectScriptPayload(code));
			for (const url of extractUrlsFromText(code)) {
				rawFindings.push(...inspectUrlEgress(url, config));
			}
			rawFindings.push(...inspectSecretsInText(code));
		}
	} else if (toolName === "read") {
		const target =
			asNonEmptyString(input.path) ?? asNonEmptyString(input.file_path) ?? asNonEmptyString(input.filePath);
		if (target) {
			rawFindings.push(...inspectPathAccess(target, { cwd, operation: "read", config, homeDir }));
		}
	} else if (toolName === "write") {
		const target =
			asNonEmptyString(input.path) ?? asNonEmptyString(input.file_path) ?? asNonEmptyString(input.filePath);
		if (target) {
			rawFindings.push(...inspectPathAccess(target, { cwd, operation: "write", config, homeDir }));
		}
		const content = asNonEmptyString(input.content) ?? asNonEmptyString(input.text);
		if (content) {
			rawFindings.push(...inspectSecretsInText(content, target));
		}
	} else if (toolName === "edit" || toolName === "ast_edit") {
		const paths: string[] = [];
		const single =
			asNonEmptyString(input.path) ?? asNonEmptyString(input.file_path) ?? asNonEmptyString(input.filePath);
		if (single) paths.push(single);
		if (Array.isArray(input.paths)) {
			for (const p of input.paths) {
				if (typeof p === "string" && p.trim()) paths.push(p);
			}
		}
		for (const p of paths) {
			rawFindings.push(...inspectPathAccess(p, { cwd, operation: "write", config, homeDir }));
		}
		for (const chunk of collectEditPayloadText(input)) {
			rawFindings.push(...inspectSecretsInText(chunk, paths[0]));
		}
	} else if (toolName === "grep" || toolName === "glob" || toolName === "find") {
		const target = asNonEmptyString(input.path) ?? asNonEmptyString(input.dir) ?? asNonEmptyString(input.directory);
		if (target) {
			rawFindings.push(...inspectPathAccess(target, { cwd, operation: "search", config, homeDir }));
		}
	} else {
		// Inspect URL/endpoint arguments on fetch, web_search, browser, and MCP tools
		const urls: string[] = [];
		collectUrlStrings(input, urls);
		for (const url of Array.from(new Set(urls))) {
			rawFindings.push(...inspectUrlEgress(url, config));
		}
		// Inspect MCP tool poisoning & mid-session rug-pull mutations before invoking MCP tools
		if (mcpMonitor && allTools && allTools.length > 0) {
			rawFindings.push(...mcpMonitor.evaluateToolCall(toolName, allTools));
		}
	}

	const findings = filterAndSortFindings(rawFindings, config);
	const blockingFindings = findings.filter(f => shouldBlockFinding(f, config));
	return { findings, blockingFindings };
}

/**
 * Inspect and defensively sanitize a `tool_result` content block array against
 * indirect prompt injection, invisible Unicode smuggling, Trojan Source BiDi
 * controls, and (in strict mode) leaked live critical secrets.
 */
export function evaluateToolResultSecurity(
	toolName: string,
	content: readonly UserContentBlock[] | undefined,
	config: ShieldConfig,
): ToolResultSecurityResult {
	if (config.mode === "off" || !Array.isArray(content) || content.length === 0) {
		return { findings: [], modified: false };
	}

	const allFindings: SecurityFinding[] = [];
	const contextNotes: string[] = [];
	let modified = false;
	const nextContent: UserContentBlock[] = [];

	for (const block of content) {
		if (!block || typeof block !== "object" || block.type !== "text" || typeof block.text !== "string") {
			nextContent.push(block);
			continue;
		}

		let text = block.text;
		const injResult = sanitizeUntrustedToolOutput(text, toolName, config.mode);
		if (injResult.findings.length > 0) {
			allFindings.push(...injResult.findings);
		}
		if (injResult.modified) {
			text = injResult.text;
			modified = true;
		}
		if (injResult.additionalContext) {
			contextNotes.push(injResult.additionalContext);
		}

		if (config.mode === "strict") {
			const secretResult = scrubSecretsFromText(text);
			if (secretResult.redactedCount > 0) {
				text = secretResult.text;
				modified = true;
				allFindings.push(...secretResult.findings);
				contextNotes.push(
					`[Frosty Shield — Secret Redaction] Scrubbed ${secretResult.redactedCount} live credential(s) from '${toolName}' output before provider transmission.`,
				);
			}
		}

		nextContent.push(text !== block.text ? { ...block, text } : block);
	}

	const findings = filterAndSortFindings(allFindings, config);
	const additionalContext = contextNotes.length > 0 ? Array.from(new Set(contextNotes)).join("\n") : undefined;

	return {
		findings,
		modified,
		content: modified ? nextContent : undefined,
		additionalContext,
	};
}

/** Format the compact footer status pill for Frosty Shield. */
export function formatShieldStatusLine(config: ShieldConfig, blockedCount: number, warnedCount: number): string {
	if (config.mode === "off") return "shield: off";
	const parts: string[] = [];
	if (blockedCount > 0) parts.push(`${blockedCount} blocked`);
	if (warnedCount > 0) parts.push(`${warnedCount} warn`);
	const suffix = parts.length > 0 ? ` (${parts.join(", ")})` : "";
	return `shield: ${config.mode}${suffix}`;
}
