import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { AgentToolResult } from "@oh-my-pi/pi-agent-core";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { LocalProtocolHandler } from "@oh-my-pi/pi-coding-agent/internal-urls";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import type { ReadToolDetails } from "@oh-my-pi/pi-coding-agent/tools/details/read";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { TempDir } from "@oh-my-pi/pi-utils";
import * as ar from "@oh-my-pi/pi-utils/ar";

function textOf(result: AgentToolResult<ReadToolDetails>): string {
	return result.content.flatMap(block => (block.type === "text" ? [block.text] : [])).join("\n");
}

describe("ReadTool local:// archive member selectors (#23671)", () => {
	let temp: TempDir;
	let tool: ReadTool;
	let localDir: string;

	const read = (target: string) => tool.execute("read", { path: target });

	beforeEach(async () => {
		temp = await TempDir.create("read-local-archive-");
		localDir = path.join(temp.path(), "local");
		await fs.mkdir(localDir, { recursive: true });
		LocalProtocolHandler.setOverride({
			getArtifactsDir: () => temp.path(),
			getSessionId: () => "probe",
		});
		const session: ToolSession = {
			cwd: temp.path(),
			hasUI: false,
			settings: Settings.isolated(),
			getSessionFile: () => null,
			getSessionSpawns: () => null,
		};
		tool = new ReadTool(session);
	});

	afterEach(async () => {
		LocalProtocolHandler.resetOverrideForTests();
		await temp.remove();
	});

	it("lists local://plain.zip and reads local://plain.zip:open.txt identically to local/plain.zip:open.txt", async () => {
		const zipPath = path.join(localDir, "plain.zip");
		await ar.writeArchive(zipPath, "zip", [
			["open.txt", Buffer.from("VISIBLE\nsecond line\nthird line\n")],
			["nested/info.json", Buffer.from('{"status":"ok","count":42}\n')],
		]);

		// Listing via local:// works and displays the member.
		const listing = textOf(await read("local://plain.zip"));
		expect(listing).toContain("open.txt");
		expect(listing).toContain("nested/");

		// Member read matches filesystem spelling.
		const fsRead = textOf(await read("local/plain.zip:open.txt"));
		const localResult = await read("local://plain.zip:open.txt");
		const localRead = textOf(localResult);
		expect(localRead).toContain("VISIBLE");
		expect(localRead).toBe(fsRead);
		expect(localResult.details?.meta?.source).toEqual({
			type: "internal",
			value: "local://plain.zip:open.txt",
		});

		// Trailing line selectors (`:raw:2-2`) and JSON queries work on local:// archive members too.
		const ranged = textOf(await read("local://plain.zip:open.txt:raw:2-2"));
		expect(ranged).toBe("second line\n");
		expect(ranged).not.toContain("VISIBLE");
		expect(ranged).not.toContain("third line");

		const queried = textOf(await read("local://plain.zip:nested/info.json?q=.status"));
		expect(queried).toContain("ok");
	});

	it("prefers a literal local:// file whose name contains a colon over archive splitting", async () => {
		const zipPath = path.join(localDir, "plain.zip");
		await ar.writeArchive(zipPath, "zip", [["open.txt", Buffer.from("FROM_ARCHIVE\n")]]);
		await Bun.write(path.join(localDir, "plain.zip:open.txt"), "LITERAL_FILE\n");

		const content = textOf(await read("local://plain.zip:open.txt"));
		expect(content).toContain("LITERAL_FILE");
		expect(content).not.toContain("FROM_ARCHIVE");
	});

	it("reports archive member misses and missing containers clearly", async () => {
		const zipPath = path.join(localDir, "plain.zip");
		await ar.writeArchive(zipPath, "zip", [["open.txt", Buffer.from("VISIBLE\n")]]);

		await expect(read("local://plain.zip:missing.txt")).rejects.toThrow("not found inside archive");
		await expect(read("local://absent.zip:open.txt")).rejects.toThrow("Local file not found");
	});
});
