import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { buildConsolidationPromptInput, truncateRawMemoriesByEntries } from "@oh-my-pi/pi-coding-agent/memories";
import { removeWithRetries } from "@oh-my-pi/pi-utils";

function makeRawMemories(entries: Array<{ threadId: string; updatedAt: number; body: string }>): string {
	const blocks = entries.map(
		entry => `## ${entry.threadId}\nupdated_at: ${entry.updatedAt}\n\n${entry.body.trim()}\n`,
	);
	return `# Raw Memories\n\n${blocks.join("\n")}`;
}

describe("phase 2 memory consolidation input (#23681)", () => {
	let memoryRoot: string;

	beforeEach(async () => {
		memoryRoot = await fs.mkdtemp(path.join(os.tmpdir(), "memory-consolidation-input-"));
	});

	afterEach(async () => {
		await removeWithRetries(memoryRoot);
	});

	it("truncates raw_memories.md by whole entries newest-first, never splitting an entry or keeping older entries over newer ones", () => {
		// Three ~30k-char entries ordered newest-first (`source_updated_at DESC`), exceeding a 20k-token (80k-char) budget.
		const makeBody = (id: string) => `BEGIN-${id}\n${"x".repeat(30_000)}\nEND-${id}`;
		const raw = makeRawMemories([
			{ threadId: "thread-new", updatedAt: 300, body: makeBody("thread-new") },
			{ threadId: "thread-mid", updatedAt: 200, body: makeBody("thread-mid") },
			{ threadId: "thread-old", updatedAt: 100, body: makeBody("thread-old") },
		]);

		const truncated = truncateRawMemoriesByEntries(raw, 20_000);

		expect(truncated.length).toBeLessThanOrEqual(20_000 * 4);
		// Newest two entries survive intact; oldest entry is dropped whole.
		expect(truncated).toContain("## thread-new");
		expect(truncated).toContain("BEGIN-thread-new");
		expect(truncated).toContain("END-thread-new");
		expect(truncated).toContain("## thread-mid");
		expect(truncated).toContain("BEGIN-thread-mid");
		expect(truncated).toContain("END-thread-mid");
		expect(truncated).not.toContain("thread-old");
		expect(truncated).not.toContain("...[truncated]...");
		expect(truncated).toContain("1 older raw memory entry omitted");
	});

	it("does not falsely split on inner ## subheadings inside a raw memory body", () => {
		const bodyWithSubheading = [
			"BEGIN-newest",
			"## Inner Subheading",
			"details under inner heading",
			"x".repeat(2_000),
			"END-newest",
		].join("\n");
		const raw = makeRawMemories([
			{ threadId: "thread-new", updatedAt: 200, body: bodyWithSubheading },
			{ threadId: "thread-old", updatedAt: 100, body: `BEGIN-old\n${"y".repeat(2_000)}\nEND-old` },
		]);

		// Budget fits thread-new whole (~2.1k chars) but not both (~4.2k chars).
		const truncated = truncateRawMemoriesByEntries(raw, 800);
		expect(truncated).toContain("## thread-new");
		expect(truncated).toContain("## Inner Subheading");
		expect(truncated).toContain("END-newest");
		expect(truncated).not.toContain("thread-old");
	});

	it("head-truncates the newest entry instead of returning empty when one entry alone exceeds the budget", () => {
		const raw = makeRawMemories([
			{ threadId: "thread-huge", updatedAt: 200, body: `START-HUGE\n${"z".repeat(5_000)}\nEND-HUGE` },
			{ threadId: "thread-old", updatedAt: 100, body: "old" },
		]);

		const truncated = truncateRawMemoriesByEntries(raw, 200);
		expect(truncated.length).toBeLessThanOrEqual(200 * 4);
		expect(truncated).toContain("## thread-huge");
		expect(truncated).toContain("START-HUGE");
		expect(truncated).not.toContain("thread-old");
		expect(truncated).toContain("1 older raw memory entry omitted");
	});

	it("passes learned.md as authoritative read-only user corrections into the phase 2 prompt", async () => {
		await Bun.write(
			path.join(memoryRoot, "raw_memories.md"),
			makeRawMemories([{ threadId: "thread-old", updatedAt: 100, body: "Rule: never push manually." }]),
		);
		await Bun.write(path.join(memoryRoot, "learned.md"), "# Learned Lessons\n\n- Push at once after every commit\n");

		const rendered = await buildConsolidationPromptInput(memoryRoot);

		expect(rendered).toContain("Push at once after every commit");
		expect(rendered).toContain("authoritative");
		expect(rendered).toContain("contradicts a learned lesson");
		expect(rendered).toContain("never push manually");
		// Phase 2 input builder must never mutate learned.md on disk.
		expect(await Bun.file(path.join(memoryRoot, "learned.md")).text()).toBe(
			"# Learned Lessons\n\n- Push at once after every commit\n",
		);
	});

	it("renders a clean placeholder when learned.md is absent", async () => {
		await Bun.write(
			path.join(memoryRoot, "raw_memories.md"),
			makeRawMemories([{ threadId: "thread-1", updatedAt: 100, body: "Prefer bun test." }]),
		);

		const rendered = await buildConsolidationPromptInput(memoryRoot);
		expect(rendered).toContain("No learned lessons yet.");
		expect(rendered).toContain("Prefer bun test.");
	});
});
