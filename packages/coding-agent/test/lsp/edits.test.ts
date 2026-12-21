import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { applyWorkspaceEditWithLsp } from "@oh-my-pi/pi-coding-agent/lsp/client";
import { applyEditsThenRename, applyWorkspaceEdit } from "@oh-my-pi/pi-coding-agent/lsp/edits";
import type { TextEdit, WorkspaceEdit } from "@oh-my-pi/pi-coding-agent/lsp/types";
import { fileToUri } from "@oh-my-pi/pi-coding-agent/lsp/uri";
import type { FileChangeReport } from "@oh-my-pi/pi-coding-agent/tools/registry";

// Rewrite `./moved` → `./renamed` on line 0 of the reference file below.
const importEdit: TextEdit[] = [
	{ range: { start: { line: 0, character: 19 }, end: { line: 0, character: 26 } }, newText: "./renamed" },
];

describe("applyEditsThenRename", () => {
	let dir: string;
	let source: string;
	let ref: string;
	const refBefore = 'import { x } from "./moved";\n';

	beforeEach(async () => {
		dir = await fs.mkdtemp(path.join(os.tmpdir(), "edits-rename-"));
		source = path.join(dir, "moved.ts");
		ref = path.join(dir, "ref.ts");
		await Bun.write(source, "export const x = 1;\n");
		await Bun.write(ref, refBefore);
	});

	afterEach(async () => {
		await fs.rm(dir, { recursive: true, force: true });
	});

	it("applies reference edits, journals them, and moves the source when the move succeeds (#23670)", async () => {
		const dest = path.join(dir, "nested", "renamed.ts");
		const changes: FileChangeReport[] = [];
		await applyEditsThenRename([{ filePath: ref, edits: importEdit }], source, dest, change => {
			changes.push(change);
		});

		expect(await Bun.file(dest).text()).toBe("export const x = 1;\n");
		expect(await Bun.file(source).exists()).toBe(false);
		expect(await Bun.file(ref).text()).toBe('import { x } from "./renamed";\n');
		expect(changes).toEqual([
			{
				path: path.resolve(ref),
				tool: "lsp",
				before: refBefore,
				after: 'import { x } from "./renamed";\n',
			},
		]);
	});

	it("rolls back reference edits and records no file changes when the move fails (#23670)", async () => {
		// A regular file stands where a dest-parent directory must be, so the
		// recursive mkdir throws ENOTDIR before the rename runs.
		const blocker = path.join(dir, "blocker");
		await Bun.write(blocker, "not a dir");
		const dest = path.join(blocker, "sub", "renamed.ts");
		const changes: FileChangeReport[] = [];

		await expect(
			applyEditsThenRename([{ filePath: ref, edits: importEdit }], source, dest, change => {
				changes.push(change);
			}),
		).rejects.toThrow();

		// Failed move must leave source, destination, and reference files untouched.
		expect(await Bun.file(ref).text()).toBe(refBefore);
		expect(await Bun.file(source).exists()).toBe(true);
		expect(await Bun.file(dest).exists()).toBe(false);
		expect(changes).toEqual([]);
	});
});

describe("LSP workspace edit file-change journaling (#23670)", () => {
	let dir: string;
	let apiFile: string;
	const original = "def record_task():\n    return 1\n";

	beforeEach(async () => {
		dir = await fs.mkdtemp(path.join(os.tmpdir(), "lsp-journal-"));
		apiFile = path.join(dir, "api.py");
		await Bun.write(apiFile, original);
	});

	afterEach(async () => {
		await fs.rm(dir, { recursive: true, force: true });
	});

	const renameEdit = (newName: string): TextEdit => ({
		range: { start: { line: 0, character: 4 }, end: { line: 0, character: 15 } },
		newText: newName,
	});

	it("journals applied WorkspaceEdit.changes edits with before/after snapshots via applyWorkspaceEditWithLsp", async () => {
		const edit: WorkspaceEdit = {
			changes: { [fileToUri(apiFile)]: [renameEdit("save_task")] },
		};
		const changes: FileChangeReport[] = [];
		const applied = await applyWorkspaceEditWithLsp(edit, dir, undefined, async change => {
			changes.push(change);
		});

		expect(applied).toHaveLength(1);
		expect(await Bun.file(apiFile).text()).toBe("def save_task():\n    return 1\n");
		expect(changes).toEqual([
			{
				path: path.resolve(apiFile),
				tool: "lsp",
				before: original,
				after: "def save_task():\n    return 1\n",
			},
		]);
	});

	it("journals applied WorkspaceEdit.documentChanges text edits and skips no-op edits", async () => {
		const edit: WorkspaceEdit = {
			documentChanges: [
				{
					textDocument: { uri: fileToUri(apiFile), version: null },
					edits: [renameEdit("update_task")],
				},
			],
		};
		const changes: FileChangeReport[] = [];
		await applyWorkspaceEdit(edit, dir, undefined, change => {
			changes.push(change);
		});
		expect(changes).toEqual([
			{
				path: path.resolve(apiFile),
				tool: "lsp",
				before: original,
				after: "def update_task():\n    return 1\n",
			},
		]);

		// Re-applying an identical replacement (no-op) must not record a duplicate journal entry.
		const noopEdit: WorkspaceEdit = {
			changes: {
				[fileToUri(apiFile)]: [
					{
						range: { start: { line: 0, character: 4 }, end: { line: 0, character: 15 } },
						newText: "update_task",
					},
				],
			},
		};
		await applyWorkspaceEdit(noopEdit, dir, undefined, change => {
			changes.push(change);
		});
		expect(changes).toHaveLength(1);
	});
});
