/**
 * Tamper-evident SHA-256 hash-chained security audit ledger for Frosty Shield.
 *
 * Records every blocked, warned, sanitized, or operator-overridden security
 * event in a cryptographic hash chain (each record hashes its canonical fields
 * together with `prevHash`). Supports:
 * - In-session memory + session-branch persistence
 * - Optional JSONL file sink (`FROSTY_AUDIT_LOG` or `/audit sink <path>`) with 0600 perms
 * - Cryptographic chain verification (`verifyAuditChain` / `verifyAuditLogFile`)
 * - SARIF 2.1.0 export for CI/SIEM tooling
 */

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { FROSTY_VERSION } from "../version";
import type { SecurityAction, SecurityCategory, SecurityFinding, SecuritySeverity } from "./types";

export const AUDIT_GENESIS_HASH = "0".repeat(64);

export interface SecurityAuditRecord {
	seq: number;
	timestamp: string;
	sessionId: string;
	agentKind: "main" | "sub";
	toolName: string;
	action: SecurityAction;
	ruleId: string;
	category: SecurityCategory;
	severity: SecuritySeverity;
	title: string;
	evidence?: string;
	prevHash: string;
	hash: string;
}

export interface AuditRecordInput {
	sessionId: string;
	agentKind: "main" | "sub";
	toolName: string;
	action: SecurityAction;
	finding: SecurityFinding;
	timestamp?: string;
}

export interface AuditChainVerification {
	valid: boolean;
	checked: number;
	brokenAtSeq?: number;
	reason?: string;
}

export interface AuditSummaryCounts {
	total: number;
	blocked: number;
	warned: number;
	sanitized: number;
	overridden: number;
}

/** Deterministic SHA-256 digest of a record's canonical payload and previous hash. */
export function computeAuditRecordHash(record: Omit<SecurityAuditRecord, "hash">): string {
	const canonical = JSON.stringify({
		seq: record.seq,
		timestamp: record.timestamp,
		sessionId: record.sessionId,
		agentKind: record.agentKind,
		toolName: record.toolName,
		action: record.action,
		ruleId: record.ruleId,
		category: record.category,
		severity: record.severity,
		title: record.title,
		evidence: record.evidence ?? null,
		prevHash: record.prevHash,
	});
	return createHash("sha256").update(canonical, "utf8").digest("hex");
}

/** Verify cryptographic integrity and sequence continuity of an audit record chain. */
export function verifyAuditChain(records: readonly SecurityAuditRecord[]): AuditChainVerification {
	let expectedPrev = AUDIT_GENESIS_HASH;
	for (let i = 0; i < records.length; i++) {
		const rec = records[i]!;
		const expectedSeq = i + 1;
		if (rec.seq !== expectedSeq) {
			return {
				valid: false,
				checked: i,
				brokenAtSeq: rec.seq,
				reason: `Sequence mismatch at index ${i}: expected seq ${expectedSeq}, got ${rec.seq}`,
			};
		}
		if (rec.prevHash !== expectedPrev) {
			return {
				valid: false,
				checked: i,
				brokenAtSeq: rec.seq,
				reason: `Broken hash link at seq ${rec.seq}: prevHash does not match prior record`,
			};
		}
		const { hash, ...payload } = rec;
		const recomputed = computeAuditRecordHash(payload);
		if (hash !== recomputed) {
			return {
				valid: false,
				checked: i,
				brokenAtSeq: rec.seq,
				reason: `Tampered payload detected at seq ${rec.seq}: hash mismatch`,
			};
		}
		expectedPrev = hash;
	}
	return { valid: true, checked: records.length };
}

/** Verify a JSONL audit log file on disk. */
export function verifyAuditLogFile(filePath: string): AuditChainVerification {
	if (!fs.existsSync(filePath)) {
		return { valid: false, checked: 0, reason: `Audit log file not found: ${filePath}` };
	}
	const raw = fs.readFileSync(filePath, "utf8");
	const lines = raw
		.split(/\r?\n/)
		.map(line => line.trim())
		.filter(Boolean);
	const records: SecurityAuditRecord[] = [];
	for (let i = 0; i < lines.length; i++) {
		try {
			records.push(JSON.parse(lines[i]!) as SecurityAuditRecord);
		} catch (error) {
			return {
				valid: false,
				checked: i,
				brokenAtSeq: i + 1,
				reason: `Malformed JSON at line ${i + 1}: ${error instanceof Error ? error.message : String(error)}`,
			};
		}
	}
	return verifyAuditChain(records);
}

function severityToSarifLevel(severity: SecuritySeverity): "error" | "warning" | "note" {
	if (severity === "critical" || severity === "high") return "error";
	if (severity === "medium") return "warning";
	return "note";
}

/** Convert audit records into a valid SARIF 2.1.0 log object. */
export function auditRecordsToSarif(records: readonly SecurityAuditRecord[]): Record<string, unknown> {
	const rulesMap = new Map<string, Record<string, unknown>>();
	for (const rec of records) {
		if (!rulesMap.has(rec.ruleId)) {
			rulesMap.set(rec.ruleId, {
				id: rec.ruleId,
				name: rec.ruleId,
				shortDescription: { text: rec.title },
				properties: { category: rec.category, severity: rec.severity },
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
						name: "frosty.omp-shield",
						version: FROSTY_VERSION,
						informationUri: "https://github.com/Refusedchalice/frosty.omp",
						rules: Array.from(rulesMap.values()),
					},
				},
				results: records.map(rec => ({
					ruleId: rec.ruleId,
					level: severityToSarifLevel(rec.severity),
					message: {
						text: `[${rec.action.toUpperCase()}] (${rec.toolName}) ${rec.title}${rec.evidence ? ` — ${rec.evidence}` : ""}`,
					},
					properties: {
						seq: rec.seq,
						timestamp: rec.timestamp,
						sessionId: rec.sessionId,
						agentKind: rec.agentKind,
						action: rec.action,
						category: rec.category,
						severity: rec.severity,
						hash: rec.hash,
						prevHash: rec.prevHash,
					},
				})),
			},
		],
	};
}

/** In-memory hash-chained audit ledger with optional JSONL disk mirror. */
export class SecurityAuditLedger {
	#records: SecurityAuditRecord[] = [];
	#sinkPath: string | undefined;

	constructor(sinkPath?: string) {
		this.#sinkPath = sinkPath;
	}

	get sinkPath(): string | undefined {
		return this.#sinkPath;
	}

	setSinkPath(sinkPath: string | undefined): void {
		this.#sinkPath = sinkPath;
	}

	clear(): void {
		this.#records = [];
	}

	restore(records: readonly SecurityAuditRecord[]): void {
		this.#records = records.map(rec => ({ ...rec }));
	}

	record(input: AuditRecordInput): SecurityAuditRecord {
		const prevHash = this.#records.length > 0 ? this.#records[this.#records.length - 1]!.hash : AUDIT_GENESIS_HASH;
		const payload: Omit<SecurityAuditRecord, "hash"> = {
			seq: this.#records.length + 1,
			timestamp: input.timestamp ?? new Date().toISOString(),
			sessionId: input.sessionId,
			agentKind: input.agentKind,
			toolName: input.toolName,
			action: input.action,
			ruleId: input.finding.ruleId,
			category: input.finding.category,
			severity: input.finding.severity,
			title: input.finding.title,
			...(input.finding.evidence ? { evidence: input.finding.evidence } : {}),
			prevHash,
		};
		const full: SecurityAuditRecord = {
			...payload,
			hash: computeAuditRecordHash(payload),
		};
		this.#records.push(full);
		this.#appendToSink(full);
		return full;
	}

	getRecords(): readonly SecurityAuditRecord[] {
		return this.#records;
	}

	getRecent(limit = 10): readonly SecurityAuditRecord[] {
		if (limit <= 0) return [];
		return this.#records.slice(-limit);
	}

	getCounts(): AuditSummaryCounts {
		let blocked = 0;
		let warned = 0;
		let sanitized = 0;
		let overridden = 0;
		for (const rec of this.#records) {
			if (rec.action === "blocked") blocked++;
			else if (rec.action === "warned") warned++;
			else if (rec.action === "sanitized") sanitized++;
			else if (rec.action === "allowed-override") overridden++;
		}
		return { total: this.#records.length, blocked, warned, sanitized, overridden };
	}

	verify(): AuditChainVerification {
		return verifyAuditChain(this.#records);
	}

	toSarif(): Record<string, unknown> {
		return auditRecordsToSarif(this.#records);
	}

	#appendToSink(record: SecurityAuditRecord): void {
		if (!this.#sinkPath) return;
		try {
			const dir = path.dirname(this.#sinkPath);
			fs.mkdirSync(dir, { recursive: true });
			const existed = fs.existsSync(this.#sinkPath);
			fs.appendFileSync(this.#sinkPath, `${JSON.stringify(record)}\n`, { encoding: "utf8", mode: 0o600 });
			if (!existed) {
				try {
					fs.chmodSync(this.#sinkPath, 0o600);
				} catch {
					// Ignore chmod errors on platforms/filesystems without POSIX perms
				}
			}
		} catch {
			// Best-effort mirror; never crash tool execution due to sink IO errors
		}
	}
}
