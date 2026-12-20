/**
 * frosty.omp Tern (MIT) native terminal workspace integration.
 *
 * Tern (https://github.com/stencil-hq/tern, MIT License by Stencil Labs) is a
 * Rust-native GPU terminal workspace that renders frosty.omp natively over the
 * Tern Surface Protocol (TSP): Mermaid diagrams, TeX math, clickable diffs and
 * tool cards, subagent trays, extension link routing (`links`), progressive
 * streaming ask SVGs, and hibernation wake frame-hold.
 */

import * as childProcess from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { isTernPane } from "@oh-my-pi/pi-tui/driver/caps/identity";
import { classifyMultiplexer } from "@oh-my-pi/pi-tui/driver/mux/detect";
import { nativeFeature, nativeRendering } from "@oh-my-pi/pi-tui/host";
import { TSP_VERSION } from "@oh-my-pi/pi-wire/tsp";

export const TERN_REPO_URL = "https://github.com/stencil-hq/tern";
export const TERN_WEBSITE_URL = "https://stencil.so/tern";
export const TERN_DOCS_URL = "https://docs.stencil.so/tern/";
export const TERN_INSTALL_SH_URL = "https://stencil.so/tern.sh";
export const TERN_INSTALL_PS1_URL = "https://stencil.so/tern.ps1";

/**
 * Matches Tern's `app/tern/src/omp.rs::SYSTEM_NOTE` so launching `frosty.omp`
 * directly inside a Tern pane gives the model the exact same awareness of
 * `tern` workspace commands as Tern's built-in agent launcher.
 */
export const TERN_SYSTEM_NOTE =
	"You are running inside Tern, a terminal multiplexer. The `tern` command controls it from your " +
	"shell: `tern --help` lists its commands, `tern COMMAND --help` explains one (`tern ls` lists " +
	"sessions, tabs and blocks; `tern split BLOCK right -- COMMAND` opens a block beside one; " +
	"`tern open FILE` shows a file in a block; `tern run`, `tern send` and `tern capture` type " +
	"into and read other blocks). `tern docs search QUERY` searches Tern's documentation and `tern " +
	"docs PAGE` prints a page of it.";

export const KNOWN_TSP_FEATURES = ["styles", "links", "tray", "blobs", "checkout", "live-audio"] as const;
export type KnownTspFeature = (typeof KNOWN_TSP_FEATURES)[number];

const VERSION_SPEC_RE = /^(?:tern-)?v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

export interface TernSpawnResult {
	status: number | null;
	stdout: string;
	stderr: string;
	error?: Error;
}

export type TernSpawnSync = (
	command: string,
	args: readonly string[],
	options?: { timeoutMs?: number; env?: NodeJS.ProcessEnv },
) => TernSpawnResult;

export interface ProbeTernOptions {
	env?: NodeJS.ProcessEnv;
	platform?: NodeJS.Platform;
	homeDir?: string;
	which?: (command: string) => string | null;
	existsSync?: (filePath: string) => boolean;
	spawnSync?: TernSpawnSync;
	isNativeRendering?: () => boolean;
	hasNativeFeature?: (name: string) => boolean;
}

export interface TernProbeResult {
	readonly platform: NodeJS.Platform;
	readonly binaryPath: string | null;
	readonly version: string | null;
	readonly inTernPane: boolean;
	readonly nativeSurfaceActive: boolean;
	readonly tspVersion: number;
	readonly negotiatedFeatures: readonly KnownTspFeature[];
	readonly tspDisabledByEnv: boolean;
	readonly multiplexer: string | null;
	readonly term: string | null;
	readonly termProgram: string | null;
	readonly daemonRunning: boolean | null;
	readonly displayServer: "wayland" | "x11" | "macos" | "windows" | "headless";
	readonly carlyOmpOverride: string | null;
}

export interface TernCommandPlan {
	readonly command: string;
	readonly args: readonly string[];
	readonly env?: NodeJS.ProcessEnv;
	readonly cwd?: string;
	readonly description: string;
}

function defaultSpawnSync(
	command: string,
	args: readonly string[],
	options?: { timeoutMs?: number; env?: NodeJS.ProcessEnv },
): TernSpawnResult {
	const result = childProcess.spawnSync(command, [...args], {
		encoding: "utf8",
		timeout: options?.timeoutMs ?? 2_000,
		env: options?.env,
		stdio: ["ignore", "pipe", "pipe"],
	});
	return {
		status: result.status,
		stdout: typeof result.stdout === "string" ? result.stdout : "",
		stderr: typeof result.stderr === "string" ? result.stderr : "",
		error: result.error,
	};
}

function defaultWhich(command: string): string | null {
	try {
		return Bun.which(command) ?? null;
	} catch {
		return null;
	}
}

/** Candidate Tern install locations from Stencil's official `install.sh` / `install.ps1`. */
export function ternCandidatePaths(platform: NodeJS.Platform, homeDir: string, env: NodeJS.ProcessEnv): string[] {
	if (platform === "darwin") {
		return [
			"/Applications/Tern.app/Contents/MacOS/tern",
			path.join(homeDir, "Applications", "Tern.app", "Contents", "MacOS", "tern"),
			path.join(homeDir, ".local", "bin", "tern"),
		];
	}
	if (platform === "win32") {
		const localAppData = env.LOCALAPPDATA ?? path.join(homeDir, "AppData", "Local");
		return [
			path.join(localAppData, "Programs", "Tern", "tern.com"),
			path.join(localAppData, "Programs", "Tern", "tern.exe"),
		];
	}
	return [path.join(homeDir, ".local", "bin", "tern"), path.join(homeDir, ".local", "share", "tern", "build", "tern")];
}

/** Locate an installed `tern` executable, preferring PATH and falling back to standard install locations. */
export function findTernBinary(options: ProbeTernOptions = {}): string | null {
	const platform = options.platform ?? process.platform;
	const homeDir = options.homeDir ?? os.homedir();
	const env = options.env ?? process.env;
	const which = options.which ?? defaultWhich;
	const exists = options.existsSync ?? fs.existsSync;

	const fromPath = which("tern");
	if (fromPath) return fromPath;
	for (const candidate of ternCandidatePaths(platform, homeDir, env)) {
		if (exists(candidate)) return candidate;
	}
	return null;
}

/** Parse version line from `tern --version` output. */
export function parseTernVersion(stdout: string): string | null {
	const firstLine = stdout
		.split(/\r?\n/)
		.map(line => line.trim())
		.find(Boolean);
	if (!firstLine) return null;
	const match = /\b(?:tern\s+)?v?(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)\b/i.exec(firstLine);
	return match?.[1] ?? firstLine;
}

function detectDisplayServer(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): TernProbeResult["displayServer"] {
	if (platform === "darwin") return "macos";
	if (platform === "win32") return "windows";
	if (env.WAYLAND_DISPLAY) return "wayland";
	if (env.DISPLAY) return "x11";
	return "headless";
}

/** Probe live Tern binary, daemon, display, and TSP native surface state. */
export function probeTernEnvironment(options: ProbeTernOptions = {}): TernProbeResult {
	const env = options.env ?? process.env;
	const platform = options.platform ?? process.platform;
	const homeDir = options.homeDir ?? os.homedir();
	const spawnSync = options.spawnSync ?? defaultSpawnSync;
	const isNative = options.isNativeRendering ?? nativeRendering;
	const hasFeature = options.hasNativeFeature ?? nativeFeature;

	const binaryPath = findTernBinary({ ...options, env, platform, homeDir });
	let version: string | null = null;
	let daemonRunning: boolean | null = null;

	if (binaryPath) {
		const ver = spawnSync(binaryPath, ["--version"], { timeoutMs: 2_000, env });
		if (ver.status === 0) {
			version = parseTernVersion(ver.stdout || ver.stderr);
		}
		const ls = spawnSync(binaryPath, ["ls"], { timeoutMs: 1_500, env });
		daemonRunning = ls.status === 0;
	}

	const nativeSurfaceActive = Boolean(isNative());
	const negotiatedFeatures = nativeSurfaceActive ? KNOWN_TSP_FEATURES.filter(feature => hasFeature(feature)) : [];

	return {
		platform,
		binaryPath,
		version,
		inTernPane: isTernPane(env),
		nativeSurfaceActive,
		tspVersion: TSP_VERSION,
		negotiatedFeatures,
		tspDisabledByEnv: env.TERN_TSP === "0",
		multiplexer: classifyMultiplexer(env),
		term: env.TERM ?? null,
		termProgram: env.TERM_PROGRAM ?? null,
		daemonRunning,
		displayServer: detectDisplayServer(platform, env),
		carlyOmpOverride: env.TERN_CARLY_OMP?.trim() || null,
	};
}

/** Resolve the executable path to pass to `tern -e ...` so Tern launches `frosty.omp`. */
export function resolveFrostyExecutable(
	options: {
		env?: NodeJS.ProcessEnv;
		homeDir?: string;
		which?: (command: string) => string | null;
		existsSync?: (filePath: string) => boolean;
	} = {},
): string {
	const env = options.env ?? process.env;
	const homeDir = options.homeDir ?? os.homedir();
	const which = options.which ?? defaultWhich;
	const exists = options.existsSync ?? fs.existsSync;

	const override = env.FROSTY_OMP_BIN?.trim();
	if (override) return override;
	const fromPath = which("frosty.omp");
	if (fromPath) return fromPath;
	const localBin = path.join(homeDir, ".local", "bin", "frosty.omp");
	if (exists(localBin)) return localBin;
	return "frosty.omp";
}

/** Validate an explicit Tern release version (`0.9.60`, `v0.9.60`, `tern-v0.9.60`). */
export function normalizeTernVersionArg(version: string): string {
	const trimmed = version.trim();
	if (!VERSION_SPEC_RE.test(trimmed)) {
		throw new Error(`Invalid Tern version "${version}". Expected semver such as 0.9.60 or v0.9.60.`);
	}
	return trimmed.replace(/^tern-/, "").replace(/^v/, "");
}

/** Build the command plan for Stencil's official signed MIT Tern installer/uninstaller. */
export function buildTernInstallPlan(options: {
	platform?: NodeJS.Platform;
	uninstall?: boolean;
	version?: string;
}): TernCommandPlan {
	const platform = options.platform ?? process.platform;
	const uninstall = options.uninstall === true;
	const version = options.version ? normalizeTernVersionArg(options.version) : undefined;
	if (uninstall && version) {
		throw new Error("--uninstall cannot be combined with --version.");
	}

	if (platform === "win32") {
		const args = uninstall ? "-Uninstall" : version ? `-Version ${version}` : "";
		const script = args
			? `& ([scriptblock]::Create((irm ${TERN_INSTALL_PS1_URL}))) ${args}`
			: `irm ${TERN_INSTALL_PS1_URL} | iex`;
		return {
			command: "powershell",
			args: ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", script],
			description: uninstall ? "Uninstall Tern (Windows)" : `Install Tern${version ? ` v${version}` : ""} (Windows)`,
		};
	}

	const unixFetchAndRun = `set -e; tmp=$(mktemp); trap 'rm -f "$tmp"' EXIT; curl -fsSL "${TERN_INSTALL_SH_URL}" -o "$tmp"; sh "$tmp"`;
	if (uninstall) {
		return {
			command: "sh",
			args: ["-c", `${unixFetchAndRun} --uninstall`],
			description: "Uninstall Tern via Stencil's signed installer",
		};
	}
	if (version) {
		return {
			command: "sh",
			args: ["-c", `${unixFetchAndRun} --version "$1"`, "frosty-tern-install", version],
			description: `Install Tern v${version} via Stencil's signed installer`,
		};
	}
	return {
		command: "sh",
		args: ["-c", unixFetchAndRun],
		description: "Install latest Tern release via Stencil's signed installer",
	};
}

/** Build the command plan to launch `frosty.omp` inside Tern (`tern [dir] -e frosty.omp ...`). */
export function buildTernLaunchPlan(options: {
	ternBinary: string;
	frostyExecutable: string;
	dir?: string;
	frostyArgs?: readonly string[];
	plain?: boolean;
	env?: NodeJS.ProcessEnv;
}): TernCommandPlan {
	const frostyArgs = options.frostyArgs ?? [];
	if (options.plain) {
		return {
			command: options.frostyExecutable,
			args: [...frostyArgs],
			cwd: options.dir,
			env: { ...(options.env ?? process.env), TERN_TSP: "0" },
			description: "Launch frosty.omp in plain terminal mode (TERN_TSP=0)",
		};
	}
	const args: string[] = [];
	if (options.dir) args.push(options.dir);
	args.push("-e", options.frostyExecutable, ...frostyArgs);
	return {
		command: options.ternBinary,
		args,
		description: `Launch frosty.omp natively inside Tern${options.dir ? ` (${options.dir})` : ""}`,
	};
}

/** Render the concise `/tern status` and `frosty.omp tern status` report. */
export function formatTernStatusReport(probe: TernProbeResult): string {
	let surfaceLine: string;
	if (probe.nativeSurfaceActive) {
		const featureList = probe.negotiatedFeatures.length > 0 ? probe.negotiatedFeatures.join(", ") : "core TSP";
		surfaceLine = `Active — Native GPU TSP v${probe.tspVersion} (features: ${featureList})`;
	} else if (probe.inTernPane && probe.tspDisabledByEnv) {
		surfaceLine = "Plain terminal backend (inside Tern pane, TERN_TSP=0 disables native TSP)";
	} else if (probe.inTernPane && probe.multiplexer) {
		surfaceLine = `Plain terminal backend (inside Tern pane, but ${probe.multiplexer} intercepts APC/TSP)`;
	} else if (probe.inTernPane) {
		surfaceLine = "In Tern pane (awaiting or fell back from TSP handshake)";
	} else {
		surfaceLine = "Plain terminal backend (outside Tern)";
	}

	const binaryLine = probe.binaryPath
		? `${probe.binaryPath}${probe.version ? ` (v${probe.version})` : ""}`
		: "not installed — run `frosty.omp tern install`";

	const daemonLine =
		probe.daemonRunning === true
			? "running"
			: probe.daemonRunning === false
				? "stopped (starts automatically when Tern opens)"
				: "not installed";

	const lines = [
		`frosty.omp × Tern Integration (${TERN_REPO_URL}, MIT):`,
		`  Surface:      ${surfaceLine}`,
		`  Tern binary:  ${binaryLine}`,
		`  Daemon:       ${daemonLine}`,
		`  Built-in TSP: v${probe.tspVersion} · hibernation wake hold · extension link routing · streaming SVGs · tray refresh`,
	];

	if (probe.carlyOmpOverride) {
		lines.push(`  Carly agent:  TERN_CARLY_OMP=${probe.carlyOmpOverride}`);
	} else {
		lines.push(`  Carly tip:    export TERN_CARLY_OMP=frosty.omp (lets Tern's Carly use frosty.omp)`);
	}

	if (!probe.nativeSurfaceActive) {
		lines.push(
			probe.binaryPath
				? "  Next step:    Run `frosty.omp tern` to open frosty.omp natively inside Tern."
				: `  Install:      Run \`frosty.omp tern install\` (or: curl -fsSL ${TERN_INSTALL_SH_URL} | sh)`,
		);
	}
	return lines.join("\n");
}

/** Render the `/tern doctor` and `frosty.omp tern doctor` diagnostics report. */
export function formatTernDoctorReport(probe: TernProbeResult): string {
	const checks: string[] = [];

	if (probe.binaryPath) {
		checks.push(`[OK]   Tern CLI found at ${probe.binaryPath}${probe.version ? ` (v${probe.version})` : ""}`);
	} else {
		const cmd =
			probe.platform === "win32" ? `irm ${TERN_INSTALL_PS1_URL} | iex` : `curl -fsSL ${TERN_INSTALL_SH_URL} | sh`;
		checks.push(`[WARN] Tern CLI not found. Install via \`frosty.omp tern install\` or: ${cmd}`);
	}

	if (probe.nativeSurfaceActive) {
		checks.push(
			`[OK]   Native Tern Surface Protocol (TSP v${probe.tspVersion}) is active (${probe.negotiatedFeatures.join(", ") || "core"})`,
		);
	} else if (probe.tspDisabledByEnv) {
		checks.push("[WARN] TERN_TSP=0 is set — unset it to re-enable Tern native rendering.");
	} else if (probe.inTernPane && probe.multiplexer) {
		checks.push(
			`[WARN] Running inside ${probe.multiplexer} within Tern; multiplexers swallow TSP APC frames. Run frosty.omp directly in a Tern pane for native UI.`,
		);
	} else {
		checks.push(
			`[INFO] Not currently inside a Tern pane (TERM_PROGRAM=${probe.termProgram ?? "unset"}, TERM=${probe.term ?? "unset"}). Launch with \`frosty.omp tern\`.`,
		);
	}

	if (probe.daemonRunning === true) {
		checks.push("[OK]   Tern session daemon is active (`tern ls` succeeded).");
	} else if (probe.binaryPath) {
		checks.push("[INFO] Tern session daemon is not running yet (starts automatically when Tern opens).");
	}

	if (probe.platform === "linux") {
		if (probe.displayServer === "headless") {
			checks.push(
				"[INFO] No Wayland/X11 display detected (headless). Use `tern web serve` or `tern remote serve` to attach from another device.",
			);
		} else {
			checks.push(`[OK]   Linux display server detected (${probe.displayServer}).`);
		}
	}

	checks.push(
		`[OK]   frosty.omp TSP support ready: native surfaces, hibernation wake hold, extension link routing, streaming ask SVGs, withdrawn tray cleanup.`,
	);

	return ["frosty.omp Tern Doctor:", ...checks.map(line => `  ${line}`)].join("\n");
}

/** Render plain-language guide explaining what Tern is and how frosty.omp uses it. */
export function formatTernInfoReport(): string {
	return [
		"Tern — Rust-native GPU Terminal Workspace (MIT, Stencil Labs)",
		`  Repo: ${TERN_REPO_URL} · Docs: ${TERN_DOCS_URL}`,
		"",
		"How Tern works with frosty.omp:",
		"  • frosty.omp already embeds the full Tern Surface Protocol (TSP v1) native backend.",
		"  • Inside Tern, frosty.omp automatically switches from ANSI text to native GPU UI:",
		"    Mermaid diagrams, TeX math, progressive streaming SVGs, clickable diffs & tool",
		"    cards, extension link clicks, subagent trays, and hibernation wake frame-hold.",
		"  • Outside Tern, frosty.omp seamlessly uses its standard terminal renderer.",
		"",
		"Quick commands:",
		"  frosty.omp tern install        Install Tern via Stencil's signed MIT installer",
		"  frosty.omp tern [dir]          Open frosty.omp inside Tern with native GPU UI",
		"  frosty.omp tern status|doctor  Inspect Tern binary, daemon, and live TSP state",
		"  frosty.omp tern plain          Run frosty.omp inside Tern with TERN_TSP=0",
		"  /tern [status|doctor|open|split|ls|install]   Slash command inside frosty.omp",
	].join("\n");
}
