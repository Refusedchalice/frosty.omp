import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { clearCache as clearFsCache } from "@oh-my-pi/pi-coding-agent/capability/fs";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { reset as resetDiscoveryCache } from "@oh-my-pi/pi-coding-agent/discovery";
import { loadAllMCPConfigs } from "@oh-my-pi/pi-coding-agent/mcp/config";
import type { MCPDiscoverOptions, MCPManager } from "@oh-my-pi/pi-coding-agent/mcp/manager";
import { cfgMcpEnableProjectConfig } from "@oh-my-pi/pi-coding-agent/mcp/settings";
import type { MCPConfigFile } from "@oh-my-pi/pi-coding-agent/mcp/types";
import { getMCPConfigPath, removeWithRetries, setProjectDir } from "@oh-my-pi/pi-utils";
import {
	type AcpHarness,
	acceptConnect,
	type ConnectSpy,
	acpRuntime,
	readMcpConfig,
	useMcpTestEnv,
	userConfigPath,
	writeMcpConfig,
} from "./helpers/halve-mcp-command";

const OK = { consumed: true } as const;
const FAILED = { consumed: true, failed: true } as const;

const stdio = (command: string, enabled?: boolean) => ({ type: "stdio" as const, command, enabled });

describe("ACP /mcp config resolution", () => {
	const env = useMcpTestEnv();
	let processDir = "";
	let acp: AcpHarness;
	let connect: ConnectSpy;

	beforeEach(async () => {
		// The session cwd deliberately differs from the process-wide project dir.
		processDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-mcp-acp-process-"));
		setProjectDir(processDir);
		acp = acpRuntime({ cwd: env.projectDir });
		connect = acceptConnect();
	});

	afterEach(async () => {
		await removeWithRetries(processDir);
	});

	const projectPath = () => getMCPConfigPath("project", env.projectDir);
	const userConfig = () => readMcpConfig(userConfigPath(env.projectDir));

	async function writeConfigs(project: MCPConfigFile, user: MCPConfigFile, projectConfigEnabled = true) {
		await writeMcpConfig(projectPath(), project);
		await writeMcpConfig(userConfigPath(env.projectDir), user);
		if (!projectConfigEnabled) cfgMcpEnableProjectConfig.set(acp.runtime.settings, false);
	}

	function expectConnectedTo(name: string, command: string) {
		expect(connect).toHaveBeenCalledTimes(1);
		expect(connect).toHaveBeenCalledWith(name, expect.objectContaining({ command }), {
			live: true,
			cwd: env.projectDir,
		});
	}

	/** `name | … | status | command [scope]` rows as `{ name: "status command [scope]" }`. */
	function listedRows(text: string | undefined) {
		const rows: Record<string, string> = {};
		for (const line of (text ?? "").split("\n").filter(Boolean)) {
			const [name, , status, detail] = line.split(" | ");
			expect(rows[name!]).toBeUndefined();
			rows[name!] = `${status} ${detail}`;
		}
		return rows;
	}

	test("list and test honor effective project entries and user enable/disable overrides", async () => {
		await writeConfigs(
			{
				mcpServers: {
					shared: stdio("project-command"),
					"disabled-shadow": stdio("project-disabled", false),
					forced: stdio("project-forced", false),
					denied: stdio("project-denied"),
				},
			},
			{
				mcpServers: {
					shared: stdio("user-command"),
					"disabled-shadow": stdio("user-shadow"),
					"user-only": stdio("user-only-command"),
				},
				disabledServers: ["denied"],
				enabledServers: ["forced"],
			},
		);

		expect(await acp.run("list")).toEqual(OK);
		expect(listedRows(acp.outputs[0])).toEqual({
			shared: "enabled project-command [project]",
			"disabled-shadow": "disabled project-disabled [project]",
			forced: "enabled project-forced [project]",
			denied: "disabled project-denied [project]",
			"user-only": "enabled user-only-command [user]",
		});
		expect(await acp.run("test disabled-shadow")).toEqual(FAILED);
		expect(await acp.run("test denied")).toEqual(FAILED);
		expect(connect).not.toHaveBeenCalled();
		expect(await acp.run("test forced")).toEqual(OK);
		expectConnectedTo("forced", "project-forced");
		expect(connect.mock.calls[0]?.[1]).toMatchObject({ enabled: false });
	});

	test("project-config opt-out exposes user entries without resurrecting project entries", async () => {
		await writeConfigs(
			{ mcpServers: { shared: stdio("project-command"), "project-only": stdio("project-only-command") } },
			{ mcpServers: { shared: stdio("user-command"), "user-only": stdio("user-only-command") } },
			false,
		);

		expect(await acp.run("list")).toEqual(OK);
		expect(listedRows(acp.outputs.at(-1))).toEqual({
			shared: "enabled user-command [user]",
			"user-only": "enabled user-only-command [user]",
		});
		expect(await acp.run("test project-only")).toEqual(FAILED);
		expect(await acp.run("test shared")).toEqual(OK);
		expectConnectedTo("shared", "user-command");
	});

	test("disable clears a force-enable so the server no longer connects", async () => {
		await writeConfigs({ mcpServers: { forced: stdio("project-forced", false) } }, { enabledServers: ["forced"] });

		expect(await acp.run("disable forced")).toEqual(OK);
		expect(await acp.run("test forced")).toEqual(FAILED);
		expect(connect).not.toHaveBeenCalled();
		expect((await userConfig()).enabledServers ?? []).not.toContain("forced");
	});

	test("enable clears a denylist entry so the server connects", async () => {
		await writeConfigs({ mcpServers: { denied: stdio("project-denied") } }, { disabledServers: ["denied"] });

		expect(await acp.run("enable denied")).toEqual(OK);
		expect(await acp.run("test denied")).toEqual(OK);
		expectConnectedTo("denied", "project-denied");
		expect((await userConfig()).disabledServers ?? []).not.toContain("denied");
	});

	test("with project config off, disable edits only user config and leaves project entries untouched", async () => {
		await writeConfigs(
			{ mcpServers: { shared: stdio("project-command"), "project-only": stdio("project-only-command") } },
			{ mcpServers: { shared: stdio("user-command") } },
			false,
		);
		const originalProjectText = await Bun.file(projectPath()).text();

		expect(await acp.run("disable shared")).toEqual(OK);
		expect(await acp.run("disable project-only")).toEqual(OK);
		expect(await acp.run("test shared")).toEqual(FAILED);
		expect(connect).not.toHaveBeenCalled();
		expect(await Bun.file(projectPath()).text()).toBe(originalProjectText);
		const user = await userConfig();
		expect(user.mcpServers?.shared).toMatchObject({ enabled: false });
		expect(user.disabledServers ?? []).toContain("project-only");
	});

	test("with project config off, enable edits the user server", async () => {
		await writeConfigs(
			{ mcpServers: { other: stdio("project-other") } },
			{ mcpServers: { other: stdio("user-other", false) } },
			false,
		);
		const originalProjectText = await Bun.file(projectPath()).text();

		expect(await acp.run("enable other")).toEqual(OK);
		expect(await acp.run("test other")).toEqual(OK);
		expectConnectedTo("other", "user-other");
		expect(await Bun.file(projectPath()).text()).toBe(originalProjectText);
		const user = await userConfig();
		expect(user.mcpServers?.other).toMatchObject({ enabled: true });
		expect(user.enabledServers ?? []).not.toContain("other");
	});

	test("disabling then re-enabling a force-enabled external server restores its override on reload", async () => {
		await Bun.write(
			path.join(env.projectDir, "opencode.json"),
			JSON.stringify({ mcp: { "ext-off": { type: "local", command: ["echo", "opencode"], enabled: false } } }),
		);
		await writeMcpConfig(userConfigPath(env.projectDir), { enabledServers: ["ext-off"] });
		async function reloaded() {
			clearFsCache();
			resetDiscoveryCache();
			return (await loadAllMCPConfigs(env.projectDir, { filterExa: false })).configs["ext-off"];
		}

		expect(await reloaded()).toMatchObject({ type: "stdio", command: "echo" });
		expect(await acp.run("disable ext-off")).toEqual(OK);
		expect(await reloaded()).toBeUndefined();
		expect(await acp.run("enable ext-off")).toEqual(OK);
		expect(await reloaded()).toMatchObject({ type: "stdio", command: "echo" });
		const user = await userConfig();
		expect(user.disabledServers ?? []).not.toContain("ext-off");
		expect(user.enabledServers ?? []).toContain("ext-off");
	});

	test("reload reconnects live MCPManager, refreshes session tools/commands, and honors updated disabledExtensions overlay (#22949)", async () => {
		await writeConfigs({ mcpServers: { alpha: stdio("alpha-cmd") } }, {});

		const overlayPath = path.join(env.projectDir, "overlay.yml");
		await Bun.write(overlayPath, "disabledExtensions:\n  - mcp:alpha\n");
		const settings = await Settings.init({ cwd: env.projectDir, configFiles: [overlayPath] });

		const liveTools = [{ name: "mcp__alpha__ping" }];
		const discoverCalls: MCPDiscoverOptions[] = [];
		const disconnectAll = vi.fn(async () => {});
		const discoverAndConnect = vi.fn(async (options?: MCPDiscoverOptions) => {
			discoverCalls.push(options ?? {});
			const loaded = await loadAllMCPConfigs(env.projectDir, options);
			return {
				tools: loaded.configs.alpha ? liveTools : [],
				errors: new Map<string, string>(),
				connectedServers: loaded.configs.alpha ? ["alpha"] : [],
				exaApiKeys: [],
			};
		});
		const manager = {
			disconnectAll,
			discoverAndConnect,
			getTools: vi.fn(() => liveTools),
		} as unknown as MCPManager;

		const liveAcp = acpRuntime({ cwd: env.projectDir, mcpManager: manager });
		liveAcp.runtime.settings = settings;
		const setMCPPromptCommands = vi.fn();
		const refreshMCPTools = vi.fn(async () => {});
		const refreshCommands = vi.fn(async () => {});
		Object.assign(liveAcp.runtime.session, {
			setMCPPromptCommands,
			refreshMCPTools,
			getEvalPreludes: () => [],
			getActiveToolNames: () => [],
		});
		liveAcp.runtime.refreshCommands = refreshCommands;

		// Initially overlay disables mcp:alpha -> reload discovers 0 servers.
		expect(await liveAcp.run("reload")).toEqual(OK);
		expect(disconnectAll).toHaveBeenCalledTimes(1);
		expect(setMCPPromptCommands).toHaveBeenCalledWith([]);
		expect(refreshMCPTools).toHaveBeenCalledTimes(1);
		expect(refreshCommands).toHaveBeenCalledTimes(1);
		expect(discoverCalls[0]?.disabledExtensions).toContain("mcp:alpha");
		expect(liveAcp.outputs.at(-1)).toBe("MCP runtime reloaded.");
		const firstLoaded = await loadAllMCPConfigs(env.projectDir, discoverCalls[0]);
		expect(firstLoaded.configs.alpha).toBeUndefined();

		// Edit the overlay to allow mcp:alpha -> reload picks up the updated overlay live.
		await Bun.write(overlayPath, "disabledExtensions: []\n");
		expect(await liveAcp.run("reload")).toEqual(OK);
		expect(disconnectAll).toHaveBeenCalledTimes(2);
		expect(discoverCalls[1]?.disabledExtensions).not.toContain("mcp:alpha");
		const secondLoaded = await loadAllMCPConfigs(env.projectDir, discoverCalls[1]);
		expect(secondLoaded.configs.alpha).toMatchObject({ type: "stdio", command: "alpha-cmd" });
	});

	test("reload without a live MCPManager keeps the fallback behavior (#22949)", async () => {
		const refreshCommands = vi.fn();
		acp.runtime.refreshCommands = refreshCommands;
		expect(await acp.run("reload")).toEqual(OK);
		expect(refreshCommands).toHaveBeenCalledTimes(1);
		expect(acp.outputs.at(-1)).toBe("MCP runtime reload requested.");
	});

	test("enable and disable apply live connect/disconnect and refresh session tools when MCPManager is present (#22949)", async () => {
		await writeConfigs({ mcpServers: { live: stdio("live-cmd", false) } }, {});

		let status: "connected" | "disconnected" = "disconnected";
		const connectServers = vi.fn(async () => {
			status = "connected";
			return { errors: new Map<string, string>() };
		});
		const disconnectServer = vi.fn(async () => {
			status = "disconnected";
		});
		const manager = {
			getConnectionStatus: () => status,
			getTools: () => (status === "connected" ? [{ name: "mcp__live__echo" }] : []),
			connectServers,
			disconnectServer,
		} as unknown as MCPManager;

		const liveAcp = acpRuntime({ cwd: env.projectDir, mcpManager: manager });
		const refreshMCPTools = vi.fn(async () => {});
		const refreshCommands = vi.fn(async () => {});
		Object.assign(liveAcp.runtime.session, {
			refreshMCPTools,
			getEvalPreludes: () => [],
			getActiveToolNames: () => [],
		});
		liveAcp.runtime.refreshCommands = refreshCommands;

		expect(await liveAcp.run("enable live")).toEqual(OK);
		expect(connectServers).toHaveBeenCalledTimes(1);
		expect(refreshMCPTools).toHaveBeenCalledWith([{ name: "mcp__live__echo" }]);
		expect(refreshCommands).toHaveBeenCalledTimes(1);

		expect(await liveAcp.run("disable live")).toEqual(OK);
		expect(disconnectServer).toHaveBeenCalledWith("live");
		expect(refreshMCPTools).toHaveBeenLastCalledWith([]);
		expect(refreshCommands).toHaveBeenCalledTimes(2);
	});
});
