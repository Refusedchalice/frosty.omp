import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { ToolChoiceQueue } from "@oh-my-pi/pi-coding-agent/session/tool-choice-queue";
import { createTools } from "@oh-my-pi/pi-coding-agent/tools";

describe("hashline multi-section rejection diagnostics (#22968)", () => {
	it("states that no file was modified and names every dropped section when one section fails", async () => {
		using dir = TempDir.createSync("omp-hashline-22968-");
		const cwd = dir.path();
		await fs.writeFile(path.join(cwd, "a.ts"), "export const a = 1;\n");
		await fs.writeFile(path.join(cwd, "b.ts"), "export const b = 2;\n");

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

		const readA = await readTool.execute("r1", { path: "a.ts" } as never, undefined, undefined, ctx);
		await readTool.execute("r2", { path: "b.ts" } as never, undefined, undefined, ctx);
		const headerA = readA.content
			.filter(block => block.type === "text")
			.map(block => block.text)
			.join("\n")
			.split("\n")[0]!;

		// Valid section for a.ts paired with an invented #0000 tag for b.ts.
		const rejected = await editTool.execute(
			"e1",
			{
				input: `${headerA}\nPUT 1-1:\n+export const a = 10;\n[b.ts#0000]\nPUT 1-1:\n+export const b = 20;\n`,
			} as never,
			undefined,
			undefined,
			ctx,
		);
		const text = rejected.content
			.filter(block => block.type === "text")
			.map(block => block.text)
			.join("\n");

		expect(rejected.isError).toBe(true);
		expect(text).toContain("b.ts");
		expect(text).toContain("No file was modified.");
		expect(text).toContain("Sections not applied: a.ts, b.ts.");
		expect(text).toContain("Resend all of them.");
		expect(await fs.readFile(path.join(cwd, "a.ts"), "utf8")).toBe("export const a = 1;\n");
		expect(await fs.readFile(path.join(cwd, "b.ts"), "utf8")).toBe("export const b = 2;\n");

		// Single-section rejection stays concise without the multi-section suffix.
		const singleRejected = await editTool.execute(
			"e2",
			{ input: "[b.ts#0000]\nPUT 1-1:\n+export const b = 20;\n" } as never,
			undefined,
			undefined,
			ctx,
		);
		const singleText = singleRejected.content
			.filter(block => block.type === "text")
			.map(block => block.text)
			.join("\n");
		expect(singleRejected.isError).toBe(true);
		expect(singleText).not.toContain("Sections not applied:");
	});
});
