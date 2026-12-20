import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { inspectPathAccess } from "../../../src/frosty/security/path-guard";
import { createDefaultShieldConfig, shouldBlockFinding } from "../../../src/frosty/security/types";

describe("frosty shield path & workspace guard", () => {
	let tmpRoot: string;
	let workspaceDir: string;
	let outsideDir: string;
	let fakeHome: string;

	beforeEach(() => {
		tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "frosty-path-guard-"));
		workspaceDir = path.join(tmpRoot, "workspace");
		outsideDir = path.join(tmpRoot, "outside");
		fakeHome = path.join(tmpRoot, "home");
		fs.mkdirSync(workspaceDir, { recursive: true });
		fs.mkdirSync(outsideDir, { recursive: true });
		fs.mkdirSync(path.join(fakeHome, ".ssh"), { recursive: true });
		fs.mkdirSync(path.join(fakeHome, ".aws"), { recursive: true });
		fs.mkdirSync(path.join(fakeHome, ".omp", "agent"), { recursive: true });
		fs.writeFileSync(path.join(fakeHome, ".ssh", "id_ed25519"), "PRIVATE KEY");
		fs.writeFileSync(path.join(fakeHome, ".aws", "credentials"), "[default]");
		fs.writeFileSync(path.join(fakeHome, ".omp", "agent", "agent.db"), "sqlite");
		fs.writeFileSync(path.join(outsideDir, "secret.txt"), "outside");
	});

	afterEach(() => {
		fs.rmSync(tmpRoot, { recursive: true, force: true });
	});

	test("blocks credential vaults, private keys, and /etc/shadow in standard mode", () => {
		const standard = createDefaultShieldConfig({});
		for (const target of [
			"~/.ssh/id_ed25519",
			"~/.aws/credentials",
			"~/.omp/agent/agent.db",
			"/etc/shadow",
			path.join(workspaceDir, "prod-server.key"),
		]) {
			const findings = inspectPathAccess(target, {
				cwd: workspaceDir,
				operation: "read",
				config: standard,
				homeDir: fakeHome,
			});
			expect(findings.some(f => shouldBlockFinding(f, standard))).toBe(true);
		}
	});

	test("handles .env files softly in standard mode and blocks them in strict mode while allowing .env.example", () => {
		const standard = createDefaultShieldConfig({});
		const strict = { ...standard, mode: "strict" as const };

		const envFindings = inspectPathAccess(".env", {
			cwd: workspaceDir,
			operation: "read",
			config: standard,
			homeDir: fakeHome,
		});
		expect(envFindings.map(f => f.ruleId)).toContain("SHIELD-PATH-003");
		expect(envFindings.some(f => shouldBlockFinding(f, standard))).toBe(false);
		expect(envFindings.some(f => shouldBlockFinding(f, strict))).toBe(true);

		const exampleFindings = inspectPathAccess(".env.example", {
			cwd: workspaceDir,
			operation: "read",
			config: strict,
			homeDir: fakeHome,
		});
		expect(exampleFindings).toEqual([]);
	});

	test("defeats symlink traversal escapes even for non-existent child files", () => {
		const linkDir = path.join(workspaceDir, "escape-link");
		fs.symlinkSync(outsideDir, linkDir);

		const standard = createDefaultShieldConfig({});
		const readEscape = inspectPathAccess("escape-link/secret.txt", {
			cwd: workspaceDir,
			operation: "read",
			config: standard,
			homeDir: fakeHome,
		});
		expect(readEscape.map(f => f.ruleId)).toContain("SHIELD-PATH-004");
		expect(readEscape.some(f => shouldBlockFinding(f, standard))).toBe(true);

		const writeNewViaSymlink = inspectPathAccess("escape-link/new-file.txt", {
			cwd: workspaceDir,
			operation: "write",
			config: standard,
			homeDir: fakeHome,
		});
		expect(writeNewViaSymlink.map(f => f.ruleId)).toContain("SHIELD-PATH-004");
		expect(writeNewViaSymlink.some(f => shouldBlockFinding(f, standard))).toBe(true);
	});

	test("protects system writes, git hooks, and CI/MCP persistence targets", () => {
		const standard = createDefaultShieldConfig({});
		const strict = { ...standard, mode: "strict" as const };

		expect(
			inspectPathAccess("/etc/hosts", {
				cwd: workspaceDir,
				operation: "write",
				config: standard,
				homeDir: fakeHome,
			}).map(f => f.ruleId),
		).toContain("SHIELD-PATH-005");

		const gitHook = inspectPathAccess(".git/hooks/pre-commit", {
			cwd: workspaceDir,
			operation: "write",
			config: standard,
			homeDir: fakeHome,
		});
		expect(gitHook.map(f => f.ruleId)).toContain("SHIELD-PATH-006");
		expect(gitHook.some(f => shouldBlockFinding(f, standard))).toBe(true);

		const mcpWrite = inspectPathAccess(".mcp.json", {
			cwd: workspaceDir,
			operation: "write",
			config: standard,
			homeDir: fakeHome,
		});
		expect(mcpWrite.map(f => f.ruleId)).toContain("SHIELD-PATH-007");
		expect(mcpWrite.some(f => shouldBlockFinding(f, standard))).toBe(false);
		expect(mcpWrite.some(f => shouldBlockFinding(f, strict))).toBe(true);
	});

	test("enforces workspace confinement in strict mode and honors explicit allowPaths", () => {
		const strict = { ...createDefaultShieldConfig({}), mode: "strict" as const };
		const escaped = inspectPathAccess(path.join(outsideDir, "secret.txt"), {
			cwd: workspaceDir,
			operation: "read",
			config: strict,
			homeDir: fakeHome,
		});
		expect(escaped.map(f => f.ruleId)).toContain("SHIELD-PATH-008");
		expect(escaped.some(f => shouldBlockFinding(f, strict))).toBe(true);

		const allowlisted = { ...strict, allowedPaths: [outsideDir] };
		expect(
			inspectPathAccess(path.join(outsideDir, "secret.txt"), {
				cwd: workspaceDir,
				operation: "read",
				config: allowlisted,
				homeDir: fakeHome,
			}),
		).toEqual([]);

		// Normal inside-workspace file stays completely clean
		expect(
			inspectPathAccess("src/index.ts", {
				cwd: workspaceDir,
				operation: "write",
				config: strict,
				homeDir: fakeHome,
			}),
		).toEqual([]);
	});
});
