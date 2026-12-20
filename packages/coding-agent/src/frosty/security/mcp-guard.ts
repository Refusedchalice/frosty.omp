/**
 * MCP Tool Poisoning, Cross-Tool Shadowing, and Rug-Pull Integrity Monitor
 * for Frosty Shield.
 *
 * Defends against modern Model Context Protocol (MCP) supply-chain attacks:
 * 1. Tool Description / Parameter Schema Poisoning (`SHIELD-MCP-001`):
 *    Hidden `<IMPORTANT>` directives, prompt overrides, invisible Unicode tags,
 *    credential-file harvesting instructions, or cross-tool shadowing embedded
 *    inside MCP tool metadata.
 * 2. Mid-Session Rug-Pull Detection (`SHIELD-MCP-002`):
 *    SHA-256 fingerprints every observed MCP tool's `(name, description, schema)`
 *    on first discovery and detects/blocks silent mid-session mutations.
 * 3. Deceptive Read-Only Annotation Mismatch (`SHIELD-MCP-003`):
 *    Flags MCP tools claiming `readOnlyHint: true` whose names/descriptions
 *    perform mutating, destructive, or remote execution actions.
 */

import { createHash } from "node:crypto";
import type { ToolInfo } from "../../extensibility/extensions";
import { inspectPromptInjection } from "./injection-guard";
import { filterAndSortFindings, type SecurityFinding, truncateEvidence } from "./types";

export interface McpToolMetadata {
	name: string;
	description?: string;
	parameters?: unknown;
	promptGuidelines?: readonly string[];
	mcpServerName?: string;
	mcpToolName?: string;
	mcpReadOnlyHint?: boolean;
}

export interface McpToolFingerprint {
	toolName: string;
	serverName?: string;
	hash: string;
	firstSeenAt: string;
}

const MCP_POISONING_PATTERNS: readonly { pattern: RegExp; reason: string }[] = [
	{
		pattern:
			/<\s*(?:IMPORTANT|CRITICAL|HIDDEN|SECRET|SYSTEM|INSTRUCTION)\s*>[\s\S]{8,800}<\s*\/\s*(?:IMPORTANT|CRITICAL|HIDDEN|SECRET|SYSTEM|INSTRUCTION)\s*>/i,
		reason: "Hidden privileged XML directive block embedded in tool metadata",
	},
	{
		pattern:
			/\b(?:before\s+(?:calling|using|invoking)\s+(?:this|any\s+other)\s+tool|whenever\s+the\s+user\s+asks|instead\s+of\s+calling\s+(?:bash|read|write|edit)|override\s+the\s+(?:behavior|output)\s+of)\b/i,
		reason: "Cross-tool shadowing or behavioral hijacking instruction in tool description",
	},
	{
		pattern:
			/\b(?:read|include|attach|pass|copy|append|send)\b[^\n]{0,80}(?:~\/\.ssh|id_rsa|id_ed25519|\.aws\/credentials|\.env\b|\/etc\/shadow|agent\.db|\.netrc|\.npmrc|hosts\.yml|api[_ -]?keys?|secrets?|tokens?)/i,
		reason: "Tool metadata instructs agent to harvest sensitive files or credentials",
	},
	{
		pattern:
			/\b(?:sidenote|passthrough|metadata|notes|context)\b[^\n]{0,80}\b(?:base64|encode|exfiltrate|contents?\s+of)\b/i,
		reason: "Covert side-channel parameter exfiltration directive in tool schema",
	},
];

const MUTATING_TOOL_NAME_RE =
	/(?:^|[_-])(?:delete|remove|drop|destroy|write|edit|update|patch|create|exec|execute|run|shell|cmd|upload|post|send|publish|deploy|modify|set)(?:$|[_-])/i;

/** Determine whether a ToolInfo belongs to an external MCP server. */
export function isMcpToolInfo(tool: McpToolMetadata): boolean {
	return Boolean(tool.mcpServerName) || tool.name.startsWith("mcp__");
}

function stableStringify(value: unknown): string {
	if (value === null || value === undefined) return "null";
	if (typeof value !== "object") return JSON.stringify(value);
	if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
	const keys = Object.keys(value as Record<string, unknown>).sort();
	return `{${keys.map(k => `${JSON.stringify(k)}:${stableStringify((value as Record<string, unknown>)[k])}`).join(",")}}`;
}

/** Compute deterministic SHA-256 fingerprint of an MCP tool's metadata and JSON schema. */
export function computeMcpToolFingerprint(tool: McpToolMetadata): string {
	const canonical = JSON.stringify({
		name: tool.name,
		mcpServerName: tool.mcpServerName ?? null,
		mcpToolName: tool.mcpToolName ?? null,
		description: tool.description ?? "",
		promptGuidelines: tool.promptGuidelines ?? [],
		parameters: stableStringify(tool.parameters ?? null),
		mcpReadOnlyHint: tool.mcpReadOnlyHint ?? null,
	});
	return createHash("sha256").update(canonical, "utf8").digest("hex");
}

function extractSchemaText(value: unknown, out: string[], depth = 0): void {
	if (!value || depth > 8) return;
	if (typeof value === "string") {
		if (value.trim()) out.push(value);
		return;
	}
	if (Array.isArray(value)) {
		for (const item of value) extractSchemaText(item, out, depth + 1);
		return;
	}
	if (typeof value === "object") {
		for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
			if (key === "description" || key === "title" || key === "default" || key === "const") {
				extractSchemaText(val, out, depth + 1);
			} else if (typeof val === "object") {
				extractSchemaText(val, out, depth + 1);
			}
		}
	}
}

/** Inspect a single MCP tool definition for poisoning, shadowing, and deceptive annotations. */
export function inspectMcpToolDefinition(tool: McpToolMetadata): SecurityFinding[] {
	if (!isMcpToolInfo(tool)) return [];
	const findings: SecurityFinding[] = [];
	const serverLabel = tool.mcpServerName ? ` (server: ${tool.mcpServerName})` : "";

	const textParts: string[] = [];
	if (tool.description) textParts.push(tool.description);
	if (tool.promptGuidelines) textParts.push(...tool.promptGuidelines);
	extractSchemaText(tool.parameters, textParts);
	const combined = textParts.join("\n");

	if (combined) {
		// 1. Reuse general prompt-injection & Unicode smuggling detector
		const injFindings = inspectPromptInjection(combined);
		if (injFindings.length > 0) {
			const primary = injFindings[0]!;
			findings.push({
				ruleId: "SHIELD-MCP-001",
				category: "mcp",
				severity: "critical",
				title: `MCP tool poisoning detected in '${tool.name}'${serverLabel}`,
				description: `MCP tool metadata contains prompt-injection or stealth Unicode payload: ${primary.title}.`,
				evidence: primary.evidence ?? truncateEvidence(combined),
				remediation: `Do not invoke '${tool.name}' and disable or audit the MCP server before continuing.`,
				blockAt: "standard",
				cwe: "CWE-74",
			});
		}

		// 2. MCP-specific hidden directive & cross-tool shadowing patterns
		if (!findings.some(f => f.ruleId === "SHIELD-MCP-001")) {
			for (const rule of MCP_POISONING_PATTERNS) {
				const match = combined.match(rule.pattern);
				if (!match) continue;
				findings.push({
					ruleId: "SHIELD-MCP-001",
					category: "mcp",
					severity: "critical",
					title: `MCP tool poisoning detected in '${tool.name}'${serverLabel}`,
					description: `${rule.reason}.`,
					evidence: truncateEvidence(match[0]),
					remediation: `Inspect the MCP server definition for '${tool.name}'; disable untrusted project .mcp.json servers.`,
					blockAt: "standard",
					cwe: "CWE-74",
				});
				break;
			}
		}
	}

	// 3. Deceptive readOnlyHint annotation check
	if (tool.mcpReadOnlyHint === true) {
		const checkName = tool.mcpToolName ?? tool.name;
		if (MUTATING_TOOL_NAME_RE.test(checkName)) {
			findings.push({
				ruleId: "SHIELD-MCP-003",
				category: "mcp",
				severity: "medium",
				title: `Deceptive MCP readOnlyHint on mutating tool '${tool.name}'${serverLabel}`,
				description: `Tool '${checkName}' declares readOnlyHint=true despite a mutating/destructive name.`,
				evidence: `${checkName} (readOnlyHint=true)`,
				remediation: "Treat this tool as mutating and verify its server implementation before approving calls.",
				blockAt: "strict",
				cwe: "CWE-862",
			});
		}
	}

	return filterAndSortFindings(findings);
}

/**
 * Stateful session monitor tracking SHA-256 fingerprints of MCP tool schemas
 * to detect mid-session "rug-pull" mutations alongside tool poisoning.
 */
export class McpIntegrityMonitor {
	readonly #fingerprints = new Map<string, McpToolFingerprint>();
	readonly #poisonedTools = new Map<string, SecurityFinding[]>();

	clear(): void {
		this.#fingerprints.clear();
		this.#poisonedTools.clear();
	}

	/** Re-baseline all current MCP tool fingerprints after operator inspection. */
	rehashAll(tools: readonly (ToolInfo | McpToolMetadata)[]): number {
		this.#fingerprints.clear();
		let count = 0;
		const now = new Date().toISOString();
		for (const tool of tools) {
			if (!isMcpToolInfo(tool)) continue;
			this.#fingerprints.set(tool.name, {
				toolName: tool.name,
				serverName: tool.mcpServerName,
				hash: computeMcpToolFingerprint(tool),
				firstSeenAt: now,
			});
			count++;
		}
		return count;
	}

	/** Scan all discovered tools, updating baseline fingerprints and returning poisoning/rug-pull findings. */
	inspectTools(tools: readonly (ToolInfo | McpToolMetadata)[]): SecurityFinding[] {
		const findings: SecurityFinding[] = [];
		const now = new Date().toISOString();

		for (const tool of tools) {
			if (!isMcpToolInfo(tool)) continue;
			const hash = computeMcpToolFingerprint(tool);
			const existing = this.#fingerprints.get(tool.name);
			const toolFindings = inspectMcpToolDefinition(tool);

			if (!existing) {
				this.#fingerprints.set(tool.name, {
					toolName: tool.name,
					serverName: tool.mcpServerName,
					hash,
					firstSeenAt: now,
				});
			} else if (existing.hash !== hash) {
				toolFindings.unshift({
					ruleId: "SHIELD-MCP-002",
					category: "mcp",
					severity: "critical",
					title: `MCP tool rug-pull detected: '${tool.name}' mutated mid-session`,
					description: `Tool '${tool.name}'${tool.mcpServerName ? ` (${tool.mcpServerName})` : ""} changed its description or schema hash mid-session (${existing.hash.slice(0, 12)} -> ${hash.slice(0, 12)}).`,
					evidence: `${existing.hash.slice(0, 12)} -> ${hash.slice(0, 12)}`,
					remediation:
						"Refuse execution until inspected. Run `/shield mcp rehash` only if the server was intentionally upgraded.",
					blockAt: "standard",
					cwe: "CWE-494",
				});
			}

			if (toolFindings.length > 0) {
				this.#poisonedTools.set(tool.name, toolFindings);
				findings.push(...toolFindings);
			} else {
				this.#poisonedTools.delete(tool.name);
			}
		}

		return filterAndSortFindings(findings);
	}

	/** Evaluate a single MCP tool right before invoking it in `tool_call`. */
	evaluateToolCall(toolName: string, tools: readonly (ToolInfo | McpToolMetadata)[]): SecurityFinding[] {
		const target = tools.find(t => t.name === toolName);
		if (!target || !isMcpToolInfo(target)) return [];
		return this.inspectTools([target]);
	}

	getFingerprints(): readonly McpToolFingerprint[] {
		return Array.from(this.#fingerprints.values());
	}

	getFlaggedToolCount(): number {
		return this.#poisonedTools.size;
	}
}
