import { parseJsonWithRepair } from "@oh-my-pi/pi-utils";
import type { ToolCall } from "../types";

/** Final arguments must not reuse the streaming parser's auto-closed preview. */
export function parseToolCallArguments(json: string | undefined): ToolCall["arguments"] {
	// Some providers omit arguments entirely for zero-argument tools.
	if (!json?.trim()) return {};
	try {
		return parseJsonWithRepair<ToolCall["arguments"]>(json);
	} catch (error) {
		return invalidToolCallArguments(json, error);
	}
}

/**
 * Maximum raw `function_call.arguments` length preserved verbatim when valid JSON.
 * OpenAI Responses rejects `function_call.arguments` longer than 1,048,576 chars
 * with HTTP 400 (`string too long`); compacting insignificant JSON whitespace
 * outside string values rescues replay without truncating real data (#22900).
 */
export const MAX_REPLAYABLE_RAW_ARGUMENTS_LENGTH = 1_048_576;

/**
 * Strip insignificant whitespace from valid JSON arguments only when the raw
 * string exceeds {@link MAX_REPLAYABLE_RAW_ARGUMENTS_LENGTH}. Preserves whitespace
 * inside string values and never truncates genuinely oversized values (#22900).
 */
export function compactOversizedJsonArguments(raw: string, parsed: unknown): string {
	if (raw.length <= MAX_REPLAYABLE_RAW_ARGUMENTS_LENGTH) return raw;
	const compact = JSON.stringify(parsed);
	return compact !== undefined && compact.length < raw.length ? compact : raw;
}

/**
 * Native Responses `function_call.arguments` to persist for replay.
 *
 * {@link parseToolCallArguments} repairs some invalid JSON (e.g. `"name": ,`) and the tool runs with the
 * repaired value; replay must carry what was executed (#14155), not the {@link invalidToolCallArguments}
 * diagnostic it substitutes for stored arguments that do not parse (#15568).
 * Returns `raw` when it already parses (compacting only oversized insignificant JSON whitespace, #22900)
 * or the arguments were unrepairable, else the executed arguments.
 */
export function replayableToolCallArguments(raw: string, executed: ToolCall["arguments"]): string {
	try {
		const parsed: unknown = JSON.parse(raw);
		return compactOversizedJsonArguments(raw, parsed);
	} catch {
		return executed && typeof executed === "object" && "__parseError" in executed ? raw : JSON.stringify(executed);
	}
}

/** Longest raw argument text kept in the parse-error diagnostic. */
export const INVALID_ARGUMENTS_RAW_LIMIT = 512;
const TRUNCATED_SUFFIX = /… \[truncated \d+ chars\]$/;

/** Bound raw argument text for a diagnostic. Text this function already bounded is returned unchanged. */
export function boundRawToolArguments(raw: string): string {
	if (raw.length <= INVALID_ARGUMENTS_RAW_LIMIT) return raw;
	if (TRUNCATED_SUFFIX.exec(raw)?.index === INVALID_ARGUMENTS_RAW_LIMIT) return raw;
	return `${raw.slice(0, INVALID_ARGUMENTS_RAW_LIMIT)}… [truncated ${raw.length - INVALID_ARGUMENTS_RAW_LIMIT} chars]`;
}

/** Preserve a bounded diagnostic, never any partially recovered executable keys. */
export function invalidToolCallArguments(raw: string, error: unknown): ToolCall["arguments"] {
	return {
		__parseError: error instanceof Error ? error.message : String(error),
		__rawJson: boundRawToolArguments(raw),
	};
}
