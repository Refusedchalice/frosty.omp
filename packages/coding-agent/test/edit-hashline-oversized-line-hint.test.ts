import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { ToolChoiceQueue } from "@oh-my-pi/pi-coding-agent/session/tool-choice-queue";
import { createTools } from "@oh-my-pi/pi-coding-agent/tools";

describe("hashline oversized line unseen-lines recovery hint (#23569)", () => {
	it("keeps :raw recovery for 51,200-byte lines and explains the 50 KiB limit for 51,201-byte lines", async () => {
		using dir = TempDir.createSync("omp-hashline-23569-");
		const cwd = dir.path();
		const sessionManager = SessionManager.inMemory(cwd);
		const queue = new ToolChoiceQueue();
		const settings = Settings.isolated({ "edit.mode": "hashline", "tools.commands": false });
		const tools = await createTools(
			{
				cwd,
				settings,
				hasUI: false,
				enableLsp: false,
				getSessionFile: () => null,
				getSessionSpawns: () => "*",
				getArtifactsDir: () => sessionManager.getArtifactsDir(),
				getToolChoiceQueue: () => queue,
				peekPendingInvoker: () => queue.peekPendingInvoker(),
			},
			["read", "edit"],
		);
		const readTool = tools.find(tool => tool.name === "read")!;
		const editTool = tools.find(tool => tool.name === "edit")!;
		const ctx = { sessionManager, settings } as never;
		const textOf = (result: { content: Array<{ type: string; text?: string }> }) =>
			result.content
				.filter(block => block.type === "text")
				.map(block => block.text ?? "")
				.join("\n");

		// Exactly 50 KiB (51,200 bytes): keeps :raw recovery hint and succeeds after reading :1:raw.
		const fitPath = "line51200.txt";
		await fs.writeFile(path.join(cwd, fitPath), `${"x".repeat(51_200)}\n`);
		const fitHeader = textOf(
			await readTool.execute("r1", { path: `${fitPath}:1-1` } as never, undefined, undefined, ctx),
		).split("\n")[0]!;
		const fitInput = `${fitHeader}\nPUT 1-1:\n+short\n`;
		const fitFirst = await editTool.execute("e1", { input: fitInput } as never, undefined, undefined, ctx);
		expect(fitFirst.isError).toBe(true);
		expect(textOf(fitFirst)).toContain("Read `line51200.txt:1:raw`");

		await readTool.execute("r2", { path: `${fitPath}:1:raw` } as never, undefined, undefined, ctx);
		const fitSecond = await editTool.execute("e2", { input: fitInput } as never, undefined, undefined, ctx);
		expect(fitSecond.isError).toBeUndefined();
		expect(await fs.readFile(path.join(cwd, fitPath), "utf8")).toBe("short\n");

		// 1 byte over 50 KiB (51,201 bytes): does NOT point to a dead-end :raw read; explains limit & alternatives.
		const overPath = "line51201.txt";
		await fs.writeFile(path.join(cwd, overPath), `${"x".repeat(51_201)}\n`);
		const overHeader = textOf(
			await readTool.execute("r3", { path: `${overPath}:1-1` } as never, undefined, undefined, ctx),
		).split("\n")[0]!;
		const overInput = `${overHeader}\nPUT 1-1:\n+short\n`;
		const overFirst = await editTool.execute("e3", { input: overInput } as never, undefined, undefined, ctx);
		const overText = textOf(overFirst);
		expect(overFirst.isError).toBe(true);
		expect(overText).not.toContain("Read `line51201.txt:1:raw`");
		expect(overText).toContain("single-line `:raw` read budget");
		expect(overText).toContain("`write`");
		expect(overText).toContain("`eval`/`bash`");
		expect(await fs.readFile(path.join(cwd, overPath), "utf8")).toBe(`${"x".repeat(51_201)}\n`);
	});
});
