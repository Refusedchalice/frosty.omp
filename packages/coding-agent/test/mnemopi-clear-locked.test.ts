import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "../src/config/settings";
import { mnemopiBackend, removeDbFiles } from "../src/mnemopi/backend";
import { AgentStorage } from "../src/session/agent-storage";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "./helpers/settings-test-state";

describe("mnemopi clear locked DB failure surfacing (#22755)", () => {
	let tmpDir: string;
	let settingsState: SettingsTestState | undefined;

	beforeEach(() => {
		settingsState = beginSettingsTest();
		tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-mnemopi-clear-"));
	});

	afterEach(() => {
		// Restore writable perms before cleanup
		for (const sub of ["agent/memories/mnemopi", "agent/memories"]) {
			const p = path.join(tmpDir, sub);
			if (fs.existsSync(p)) {
				try {
					fs.chmodSync(p, 0o755);
				} catch {
					// ignore
				}
			}
		}
		restoreSettingsTestState(settingsState);
		AgentStorage.close();
		fs.rmSync(tmpDir, { recursive: true, force: true });
	});

	test("removeDbFiles retries EBUSY and reports surviving locked files while ignoring ENOENT", async () => {
		let attempts = 0;
		const failed = await removeDbFiles(["/fake/mnemopi.db"], {
			retries: 2,
			retryDelayMs: 1,
			removeFile: async target => {
				if (target.endsWith("-shm")) {
					const err = new Error("missing") as NodeJS.ErrnoException;
					err.code = "ENOENT";
					throw err;
				}
				if (target.endsWith("-wal")) {
					attempts++;
					const err = new Error("busy") as NodeJS.ErrnoException;
					err.code = "EBUSY";
					throw err;
				}
			},
		});

		// 1 initial attempt + 2 retries = 3 attempts for EBUSY file
		expect(attempts).toBe(3);
		expect(failed).toEqual([{ path: "/fake/mnemopi.db-wal", code: "EBUSY" }]);
	});

	test("mnemopiBackend.clear throws naming locked DB files instead of silently succeeding", async () => {
		const cwd = path.join(tmpDir, "work");
		const agentDir = path.join(tmpDir, "agent");
		const dbDir = path.join(agentDir, "memories", "mnemopi");
		fs.mkdirSync(cwd, { recursive: true });
		fs.mkdirSync(path.join(dbDir, "banks"), { recursive: true });
		const dbFile = path.join(dbDir, "mnemopi.db");
		fs.writeFileSync(dbFile, "locked-db");
		fs.writeFileSync(`${dbFile}-wal`, "locked-wal");

		const settings = await Settings.init({ cwd, agentDir });
		const session = { settings, sessionId: undefined } as unknown as Parameters<typeof mnemopiBackend.clear>[2];

		if (process.platform !== "win32" && process.getuid?.() !== 0) {
			fs.chmodSync(dbDir, 0o555);
			let caught: Error | undefined;
			try {
				await mnemopiBackend.clear(agentDir, cwd, session);
			} catch (err) {
				caught = err as Error;
			} finally {
				fs.chmodSync(dbDir, 0o755);
			}
			expect(caught).toBeDefined();
			expect(caught?.message).toContain("Failed to remove locked memory DB file(s):");
			expect(caught?.message).toContain(dbFile);
			expect(caught?.message).toContain("Close other omp sessions");
			// Files remain untouched since removal failed
			expect(fs.existsSync(dbFile)).toBe(true);
		}

		// Once unlocked, clear succeeds cleanly
		await mnemopiBackend.clear(agentDir, cwd, session);
		expect(fs.existsSync(dbFile)).toBe(false);
		expect(fs.existsSync(`${dbFile}-wal`)).toBe(false);
	});
});
