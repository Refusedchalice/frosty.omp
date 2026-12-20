/**
 * Launch frosty.omp inside Tern or manage/diagnose Tern integration.
 */

import * as childProcess from "node:child_process";
import { postmortem } from "@oh-my-pi/pi-utils";
import { Args, Command, Flags } from "@oh-my-pi/pi-utils/cli";
import { ternHelp as commandHelp } from "../cli/command-help";
import {
	buildTernInstallPlan,
	buildTernLaunchPlan,
	findTernBinary,
	formatTernDoctorReport,
	formatTernInfoReport,
	formatTernStatusReport,
	probeTernEnvironment,
	resolveFrostyExecutable,
} from "../frosty/tern";

const ACTIONS = ["open", "status", "doctor", "install", "uninstall", "plain", "ls", "info"] as const;
type TernAction = (typeof ACTIONS)[number];

function runInteractive(
	command: string,
	args: readonly string[],
	options?: { env?: NodeJS.ProcessEnv; cwd?: string },
): number {
	const result = childProcess.spawnSync(command, [...args], {
		stdio: "inherit",
		env: options?.env ?? process.env,
		cwd: options?.cwd,
	});
	if (result.error) {
		process.stderr.write(`error: failed to run ${command}: ${result.error.message}\n`);
		return 1;
	}
	return result.status ?? 0;
}

export default class Tern extends Command {
	static description = commandHelp.description;
	static args = {
		action: Args.string({
			description: "Action: open (default), status, doctor, install, uninstall, plain, ls, or info",
			required: false,
		}),
		extra: Args.string({
			description: "Optional target directory or arguments forwarded to frosty.omp",
			required: false,
			multiple: true,
		}),
	};

	static flags = {
		dir: Flags.string({
			char: "d",
			description: "Working directory for `tern open`",
		}),
		version: Flags.string({
			description: "Specific Tern release version for `tern install` (e.g. 0.9.60)",
		}),
		json: Flags.boolean({
			description: "Emit structured JSON for `tern status` / `tern doctor`",
			default: false,
		}),
	};

	static examples = [
		"frosty.omp tern",
		"frosty.omp tern status",
		"frosty.omp tern doctor",
		"frosty.omp tern install",
		"frosty.omp tern open ~/projects/my-app",
		"frosty.omp tern plain",
		"frosty.omp tern info",
	];

	async run(): Promise<void> {
		const { args, flags } = await this.parse(Tern);
		const rawAction = args.action?.trim();
		const extra = Array.isArray(args.extra) ? args.extra : args.extra ? [args.extra] : [];

		let action: TernAction = "open";
		let passThrough = extra;
		let dir = flags.dir;

		if (rawAction) {
			if ((ACTIONS as readonly string[]).includes(rawAction)) {
				action = rawAction as TernAction;
			} else {
				// `frosty.omp tern ~/src` opens Tern in `~/src` running frosty.omp.
				action = "open";
				dir ??= rawAction;
			}
		}

		if (action === "info") {
			process.stdout.write(`${formatTernInfoReport()}\n`);
			await postmortem.quit(0);
			return;
		}

		if (action === "status" || action === "doctor") {
			const probe = probeTernEnvironment();
			if (flags.json) {
				process.stdout.write(`${JSON.stringify(probe, null, 2)}\n`);
			} else {
				const report = action === "doctor" ? formatTernDoctorReport(probe) : formatTernStatusReport(probe);
				process.stdout.write(`${report}\n`);
			}
			await postmortem.quit(0);
			return;
		}

		if (action === "install" || action === "uninstall") {
			let plan;
			try {
				plan = buildTernInstallPlan({
					uninstall: action === "uninstall",
					version: flags.version,
				});
			} catch (err) {
				process.stderr.write(`error: ${err instanceof Error ? err.message : String(err)}\n`);
				await postmortem.quit(1);
				return;
			}
			process.stdout.write(`${plan.description}...\n`);
			const code = runInteractive(plan.command, plan.args, { env: plan.env });
			await postmortem.quit(code);
			return;
		}

		if (action === "ls") {
			const ternBinary = findTernBinary();
			if (!ternBinary) {
				process.stderr.write("error: `tern` is not installed. Run `frosty.omp tern install` first.\n");
				await postmortem.quit(1);
				return;
			}
			const code = runInteractive(ternBinary, ["ls", ...passThrough]);
			await postmortem.quit(code);
			return;
		}

		if (action === "plain") {
			const frostyExecutable = resolveFrostyExecutable();
			const plan = buildTernLaunchPlan({
				ternBinary: "tern",
				frostyExecutable,
				dir,
				frostyArgs: passThrough,
				plain: true,
			});
			const code = runInteractive(plan.command, plan.args, { env: plan.env, cwd: plan.cwd });
			await postmortem.quit(code);
			return;
		}

		// action === "open"
		const ternBinary = findTernBinary();
		if (!ternBinary) {
			const probe = probeTernEnvironment();
			process.stderr.write(
				`${formatTernStatusReport(probe)}\n\nRun \`frosty.omp tern install\` to install Tern (MIT, Stencil Labs).\n`,
			);
			await postmortem.quit(1);
			return;
		}

		if (!dir && passThrough.length > 0 && !passThrough[0]!.startsWith("-")) {
			dir = passThrough[0];
			passThrough = passThrough.slice(1);
		}
		const launchDir = dir ?? process.env.OMP_LAUNCH_CWD ?? process.cwd();
		const frostyExecutable = resolveFrostyExecutable();
		const plan = buildTernLaunchPlan({
			ternBinary,
			frostyExecutable,
			dir: launchDir,
			frostyArgs: passThrough,
		});
		const code = runInteractive(plan.command, plan.args, { env: plan.env });
		await postmortem.quit(code);
	}
}
