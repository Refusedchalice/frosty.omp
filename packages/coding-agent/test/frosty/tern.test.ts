import { describe, expect, it } from "bun:test";
import { commands } from "../../src/cli-commands";
import type { ExtensionAPI, ExtensionContext } from "../../src/extensibility/extensions";
import { createFrostyExtensionWithOptions } from "../../src/frosty";
import {
	buildTernInstallPlan,
	buildTernLaunchPlan,
	findTernBinary,
	formatTernDoctorReport,
	formatTernInfoReport,
	formatTernStatusReport,
	normalizeTernVersionArg,
	parseTernVersion,
	probeTernEnvironment,
	resolveFrostyExecutable,
	TERN_INSTALL_SH_URL,
	TERN_REPO_URL,
	TERN_SYSTEM_NOTE,
} from "../../src/frosty/tern";

describe("frosty.omp Tern integration helpers", () => {
	it("registers `tern` in top-level CLI commands so args never leak to the LLM", () => {
		const entry = commands.find(cmd => cmd.name === "tern");
		expect(entry).toBeDefined();
		expect(entry?.help?.description).toContain("Tern");
	});

	it("locates tern binaries across Linux, macOS, and Windows install paths", () => {
		expect(
			findTernBinary({
				platform: "linux",
				homeDir: "/home/alice",
				env: {},
				which: () => "/usr/local/bin/tern",
				existsSync: () => false,
			}),
		).toBe("/usr/local/bin/tern");

		expect(
			findTernBinary({
				platform: "linux",
				homeDir: "/home/alice",
				env: {},
				which: () => null,
				existsSync: p => p === "/home/alice/.local/share/tern/build/tern",
			}),
		).toBe("/home/alice/.local/share/tern/build/tern");

		expect(
			findTernBinary({
				platform: "darwin",
				homeDir: "/Users/alice",
				env: {},
				which: () => null,
				existsSync: p => p === "/Applications/Tern.app/Contents/MacOS/tern",
			}),
		).toBe("/Applications/Tern.app/Contents/MacOS/tern");

		expect(
			findTernBinary({
				platform: "win32",
				homeDir: "C:\\Users\\alice",
				env: { LOCALAPPDATA: "C:\\Users\\alice\\AppData\\Local" },
				which: () => null,
				existsSync: p => p.endsWith("tern.com"),
			}),
		).toContain("tern.com");
	});

	it("parses `tern --version` output cleanly", () => {
		expect(parseTernVersion("tern 0.9.60 (abc1234)\n")).toBe("0.9.60");
		expect(parseTernVersion("v1.2.3-beta.1")).toBe("1.2.3-beta.1");
		expect(parseTernVersion("   \n")).toBeNull();
	});

	it("probes native TSP features, daemon health, multiplexers, and display servers", () => {
		const active = probeTernEnvironment({
			platform: "linux",
			homeDir: "/home/alice",
			env: {
				TERM_PROGRAM: "tern",
				TERM: "xterm-kitty",
				WAYLAND_DISPLAY: "wayland-0",
				TERN_CARLY_OMP: "frosty.omp",
			},
			which: () => "/home/alice/.local/bin/tern",
			spawnSync: (_cmd, args) => {
				if (args[0] === "--version") return { status: 0, stdout: "tern 0.9.60 (deadbeef)\n", stderr: "" };
				if (args[0] === "ls") return { status: 0, stdout: "session main\n", stderr: "" };
				return { status: 1, stdout: "", stderr: "" };
			},
			isNativeRendering: () => true,
			hasNativeFeature: name => name === "styles" || name === "links" || name === "tray",
		});

		expect(active.nativeSurfaceActive).toBe(true);
		expect(active.inTernPane).toBe(true);
		expect(active.version).toBe("0.9.60");
		expect(active.daemonRunning).toBe(true);
		expect(active.displayServer).toBe("wayland");
		expect(active.negotiatedFeatures).toEqual(["styles", "links", "tray"]);
		expect(active.carlyOmpOverride).toBe("frosty.omp");

		const statusText = formatTernStatusReport(active);
		expect(statusText).toContain("Native GPU TSP v1");
		expect(statusText).toContain("styles, links, tray");
		expect(statusText).toContain("v0.9.60");
		expect(statusText).toContain("TERN_CARLY_OMP=frosty.omp");

		const doctorText = formatTernDoctorReport(active);
		expect(doctorText).toContain("[OK]   Tern CLI found");
		expect(doctorText).toContain("[OK]   Native Tern Surface Protocol");
		expect(doctorText).toContain("[OK]   Tern session daemon is active");
		expect(doctorText).toContain("[OK]   Linux display server detected (wayland)");

		// Inside Tern behind tmux with TERN_TSP=0 on headless Linux
		const muxed = probeTernEnvironment({
			platform: "linux",
			homeDir: "/home/alice",
			env: { TERM_PROGRAM: "tern", TMUX: "/tmp/tmux-1000/default,123,0", TERN_TSP: "0" },
			which: () => null,
			existsSync: () => false,
			isNativeRendering: () => false,
		});
		expect(muxed.tspDisabledByEnv).toBe(true);
		expect(muxed.multiplexer).toBe("tmux");
		expect(muxed.displayServer).toBe("headless");
		expect(formatTernDoctorReport(muxed)).toContain("TERN_TSP=0 is set");
		expect(formatTernDoctorReport(muxed)).toContain("headless");
	});

	it("builds safe launch and signed installer command plans", () => {
		const launch = buildTernLaunchPlan({
			ternBinary: "/home/alice/.local/bin/tern",
			frostyExecutable: "/home/alice/.local/bin/frosty.omp",
			dir: "/home/alice/repo",
			frostyArgs: ["-c"],
		});
		expect(launch.command).toBe("/home/alice/.local/bin/tern");
		expect(launch.args).toEqual(["/home/alice/repo", "-e", "/home/alice/.local/bin/frosty.omp", "-c"]);

		const plain = buildTernLaunchPlan({
			ternBinary: "/home/alice/.local/bin/tern",
			frostyExecutable: "/home/alice/.local/bin/frosty.omp",
			frostyArgs: ["-p", "hi"],
			plain: true,
			env: { PATH: "/usr/bin" },
		});
		expect(plain.command).toBe("/home/alice/.local/bin/frosty.omp");
		expect(plain.args).toEqual(["-p", "hi"]);
		expect(plain.env?.TERN_TSP).toBe("0");

		const unixInstall = buildTernInstallPlan({ platform: "linux", version: "tern-v0.9.60" });
		expect(unixInstall.command).toBe("sh");
		expect(unixInstall.args[1]).toContain("set -e;");
		expect(unixInstall.args[1]).toContain(TERN_INSTALL_SH_URL);
		expect(unixInstall.args[1]).toContain('-o "$tmp"');
		expect(unixInstall.args[3]).toBe("0.9.60");

		const winUninstall = buildTernInstallPlan({ platform: "win32", uninstall: true });
		expect(winUninstall.command).toBe("powershell");
		expect(winUninstall.args.at(-1)).toContain("-Uninstall");

		expect(normalizeTernVersionArg("v0.9.60")).toBe("0.9.60");
		expect(() => normalizeTernVersionArg("0.9.60; rm -rf /")).toThrow("Invalid Tern version");
		expect(() => buildTernInstallPlan({ uninstall: true, version: "0.9.60" })).toThrow("cannot be combined");

		expect(
			resolveFrostyExecutable({
				env: {},
				homeDir: "/home/alice",
				which: () => null,
				existsSync: p => p === "/home/alice/.local/bin/frosty.omp",
			}),
		).toBe("/home/alice/.local/bin/frosty.omp");

		expect(formatTernInfoReport()).toContain(TERN_REPO_URL);
	});
});

describe("frosty extension /tern command and system awareness", () => {
	function setupExtension(env: NodeJS.ProcessEnv) {
		const commandsMap = new Map<
			string,
			{
				handler: (args: string, ctx: ExtensionContext) => Promise<void>;
				getArgumentCompletions?: (prefix: string) => unknown;
			}
		>();
		const handlers = new Map<string, (event: unknown, ctx: ExtensionContext) => Promise<unknown>>();
		const notifications: Array<{ msg: string; level: string }> = [];

		const pi = {
			pi: { settings: undefined },
			setLabel: () => {},
			registerCommand: (
				name: string,
				def: {
					handler: (args: string, ctx: ExtensionContext) => Promise<void>;
					getArgumentCompletions?: (prefix: string) => unknown;
				},
			) => {
				commandsMap.set(name, def);
			},
			on: (event: string, fn: (event: unknown, ctx: ExtensionContext) => Promise<unknown>) => {
				handlers.set(event, fn);
			},
			appendEntry: () => {},
			getActiveTools: () => ["read", "write", "edit", "bash", "grep", "glob"],
			getAllTools: () => [
				{ name: "read" },
				{ name: "write" },
				{ name: "edit" },
				{ name: "bash" },
				{ name: "grep" },
				{ name: "glob" },
			],
			setActiveTools: async () => {},
		} as unknown as ExtensionAPI;

		const ctx = {
			cwd: "/tmp/project",
			agent: { kind: "main" },
			sessionManager: {
				getSessionId: () => "test-session",
				getBranch: () => [],
			},
			ui: {
				notify: (msg: string, level: string) => {
					notifications.push({ msg, level });
				},
				setStatus: () => {},
			},
		} as unknown as ExtensionContext;

		createFrostyExtensionWithOptions({ env, disableUnconfiguredRecap: false, shareShieldWithSubagents: false })(pi);
		return { commandsMap, handlers, notifications, ctx };
	}

	it("registers /tern with completions and handles status, doctor, info, install, and help", async () => {
		const { commandsMap, notifications, ctx } = setupExtension({ TERM_PROGRAM: "xterm" });
		const ternCmd = commandsMap.get("tern");
		expect(ternCmd).toBeDefined();
		expect(ternCmd?.getArgumentCompletions?.("st")).toEqual([{ value: "status", label: "status" }]);

		await ternCmd!.handler("info", ctx);
		expect(notifications.at(-1)?.msg).toContain("Tern — Rust-native GPU Terminal Workspace");

		await ternCmd!.handler("status", ctx);
		expect(notifications.at(-1)?.msg).toContain("frosty.omp × Tern Integration");

		await ternCmd!.handler("doctor", ctx);
		expect(notifications.at(-1)?.msg).toContain("frosty.omp Tern Doctor:");

		await ternCmd!.handler("install", ctx);
		expect(notifications.at(-1)?.msg).toContain("https://stencil.so/tern.sh");

		await ternCmd!.handler("help", ctx);
		expect(notifications.at(-1)?.msg).toContain("/tern split");
	});

	it("appends TERN_SYSTEM_NOTE on before_agent_start inside a Tern pane without duplicating", async () => {
		const inTern = setupExtension({ TERM_PROGRAM: "tern" });
		const beforeStart = inTern.handlers.get("before_agent_start");
		expect(beforeStart).toBeDefined();

		const injected = (await beforeStart!(
			{ type: "before_agent_start", reason: "prompt", prompt: "hi", systemPrompt: ["base prompt"] },
			inTern.ctx,
		)) as { systemPrompt?: string[] } | undefined;
		expect(injected?.systemPrompt).toEqual(["base prompt", TERN_SYSTEM_NOTE]);

		// Does not duplicate when Tern's launcher already supplied the note.
		const alreadyPresent = await beforeStart!(
			{
				type: "before_agent_start",
				reason: "prompt",
				prompt: "hi",
				systemPrompt: ["base prompt", TERN_SYSTEM_NOTE],
			},
			inTern.ctx,
		);
		expect(alreadyPresent).toBeUndefined();

		// Skipped outside Tern or when TERN_TSP=0.
		const plain = setupExtension({ TERM_PROGRAM: "tern", TERN_TSP: "0" });
		expect(
			await plain.handlers.get("before_agent_start")!(
				{ type: "before_agent_start", reason: "prompt", prompt: "hi", systemPrompt: ["base prompt"] },
				plain.ctx,
			),
		).toBeUndefined();
	});
});
