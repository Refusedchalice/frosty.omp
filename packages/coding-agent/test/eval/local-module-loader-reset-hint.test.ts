import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { LocalModuleLoader, resolveBareSpecifierWithinProject } from "../../src/eval/js/shared/local-module-loader";

describe("JS eval bare-package stale-cache diagnostic (#22643)", () => {
	let tmpDir: string;

	beforeEach(() => {
		tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-eval-reset-hint-"));
	});

	afterEach(() => {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	});

	test("does not suggest reset: true when <pkg>/package.json already resolves (broken export target)", async () => {
		const pkgDir = path.join(tmpDir, "node_modules", "@scope", "broken-export");
		fs.mkdirSync(pkgDir, { recursive: true });
		fs.writeFileSync(
			path.join(pkgDir, "package.json"),
			JSON.stringify({
				name: "@scope/broken-export",
				version: "1.0.0",
				exports: { ".": "./dist/missing.js" },
			}),
		);

		const loader = new LocalModuleLoader("test-session");
		let caught: Error | undefined;
		try {
			await loader.resolveForRun(tmpDir, "@scope/broken-export");
		} catch (err) {
			caught = err as Error;
		}
		expect(caught).toBeDefined();
		expect(caught?.message).toContain("Cannot find package");
		expect(caught?.message).not.toContain("rerun the cell with reset: true");
	});

	test("still suggests reset: true when <pkg>/package.json is also invisible to the resolver", () => {
		const pkgDir = path.join(tmpDir, "node_modules", "late-installed-pkg");
		fs.mkdirSync(pkgDir, { recursive: true });
		fs.writeFileSync(path.join(pkgDir, "package.json"), JSON.stringify({ name: "late-installed-pkg" }));

		const staleResolver = (specifier: string, from: string): string => {
			throw new Error(`Cannot find package '${specifier}' imported from ${from}`);
		};

		expect(() => resolveBareSpecifierWithinProject("late-installed-pkg", tmpDir, staleResolver)).toThrow(
			/rerun the cell with reset: true/,
		);
	});
});
