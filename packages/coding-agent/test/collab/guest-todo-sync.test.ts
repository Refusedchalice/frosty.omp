/**
 * Regression test for upstream issue #22699: a joined collab guest's TodoTracker
 * and persistent TODO panel must stay in sync with host todo tool results, host
 * `/todo` (`user_todo_edit`) edits, and host tree/branch moves.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, type Mock, spyOn } from "bun:test";
import * as os from "node:os";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { Model, ToolResultMessage } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { CollabGuestLink } from "@oh-my-pi/pi-coding-agent/collab/guest";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { TodoItem, TodoPhase } from "@oh-my-pi/pi-coding-agent/tools/details/todo";
import { USER_TODO_EDIT_CUSTOM_TYPE } from "@oh-my-pi/pi-coding-agent/tools/todo";
import { refreshDirsFromEnv, TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { defer, guestContext, hostContext, runDeferred, startHost, until } from "../helpers/tcodingagen21";
import { installInMemoryRelay, uninstallInMemoryRelay } from "./helpers/in-memory-relay";

const homeDir = TempDir.createSync("pi-collab-guest-todo-home-");
const authStorage = createInMemoryAuthStorage();
let modelRegistry: ModelRegistry;
let model: Model;
let homedirSpy: Mock<typeof os.homedir>;

beforeAll(() => {
	homedirSpy = spyOn(os, "homedir").mockReturnValue(homeDir.path());
	refreshDirsFromEnv();
	installInMemoryRelay();
	authStorage.keys.setRuntime("anthropic", "test-key");
	modelRegistry = new ModelRegistry(authStorage);
	model = getBundledModel("anthropic", "claude-sonnet-4-5")!;
});

afterEach(runDeferred);

afterAll(async () => {
	uninstallInMemoryRelay();
	authStorage.close();
	homedirSpy.mockRestore();
	refreshDirsFromEnv();
	await homeDir.remove().catch(() => {});
});

function todoResult(op: string, phases: TodoPhase[]): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId: `todo-${op}-${Date.now()}`,
		toolName: "todo",
		content: [{ type: "text", text: "ok" }],
		details: { op, phases },
		isError: false,
		timestamp: Date.now(),
	};
}

async function joinedGuestWithPanel(hostManager: SessionManager): Promise<{
	session: AgentSession;
	panelUpdates: Array<TodoItem[] | TodoPhase[]>;
}> {
	const host = await startHost(hostContext({ sessionManager: hostManager }));
	const dir = TempDir.createSync("pi-collab-guest-todo-");
	const manager = SessionManager.create(dir.path(), dir.path());
	const agent = new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] } });
	const session = new AgentSession({ agent, sessionManager: manager, settings: Settings.isolated(), modelRegistry });
	const panelUpdates: Array<TodoItem[] | TodoPhase[]> = [];
	const guest = new CollabGuestLink(
		guestContext({
			sessionManager: manager,
			session,
			viewSession: session,
			setTodos: (todos: TodoItem[] | TodoPhase[]) => {
				panelUpdates.push(todos);
			},
		}),
	);
	defer(async () => {
		await guest.leave("test cleanup").catch(() => {});
		await session.dispose().catch(() => {});
		await dir.remove().catch(() => {});
	});
	await guest.join(host.link);
	return { session, panelUpdates };
}

describe("collab guest TODO sync (#22699)", () => {
	it("updates guest TodoTracker and TODO panel from replicated host todo tool results and /todo edits", async () => {
		const hostManager = SessionManager.inMemory();
		hostManager.appendMessage({ role: "user", content: "Create todos", timestamp: 1 });
		const { session, panelUpdates } = await joinedGuestWithPanel(hostManager);
		expect(session.getTodoPhases()).toEqual([]);

		const initialPhases: TodoPhase[] = [
			{
				name: "Tasks",
				tasks: [
					{ content: "alpha", status: "pending" },
					{ content: "beta", status: "pending" },
					{ content: "gamma", status: "pending" },
				],
			},
		];
		const initId = hostManager.appendMessage(todoResult("init", initialPhases));
		await until(() => session.sessionManager.getEntry(initId) !== undefined, "guest missed todo init entry");
		expect(session.getTodoPhases()).toEqual(initialPhases);
		expect(panelUpdates.at(-1)).toEqual(initialPhases);

		const updatedPhases: TodoPhase[] = [
			{
				name: "Tasks",
				tasks: [
					{ content: "alpha", status: "completed" },
					{ content: "beta", status: "in_progress" },
					{ content: "gamma", status: "pending" },
				],
			},
		];
		const updateId = hostManager.appendMessage(todoResult("update", updatedPhases));
		await until(() => session.sessionManager.getEntry(updateId) !== undefined, "guest missed todo update entry");
		expect(session.getTodoPhases()).toEqual(updatedPhases);
		expect(panelUpdates.at(-1)).toEqual(updatedPhases);

		// Host `/todo` edit (`user_todo_edit` custom entry) replicates and updates guest too.
		const editedPhases: TodoPhase[] = [
			{
				name: "Tasks",
				tasks: [
					{ content: "alpha", status: "completed" },
					{ content: "beta", status: "completed" },
					{ content: "gamma", status: "pending" },
				],
			},
		];
		const editId = hostManager.appendCustomEntry(USER_TODO_EDIT_CUSTOM_TYPE, { phases: editedPhases });
		await until(() => session.sessionManager.getEntry(editId) !== undefined, "guest missed user_todo_edit entry");
		expect(session.getTodoPhases()).toEqual(editedPhases);
		expect(panelUpdates.at(-1)).toEqual(editedPhases);
	});

	it("recomputes guest todos when the host moves branches via branch_summary", async () => {
		const hostManager = SessionManager.inMemory();
		const rootId = hostManager.appendMessage({ role: "user", content: "Start", timestamp: 1 });
		const { session, panelUpdates } = await joinedGuestWithPanel(hostManager);

		const phases: TodoPhase[] = [{ name: "Tasks", tasks: [{ content: "branch task", status: "pending" }] }];
		const todoId = hostManager.appendMessage(todoResult("init", phases));
		await until(() => session.sessionManager.getEntry(todoId) !== undefined, "guest missed todo entry");
		expect(session.getTodoPhases()).toEqual(phases);

		// Move host back to root (before the todo existed) with a branch_summary.
		const summaryId = hostManager.branchWithSummary(rootId, "Switched back to root branch");
		await until(() => session.sessionManager.getEntry(summaryId) !== undefined, "guest missed branch_summary entry");
		expect(session.getTodoPhases()).toEqual([]);
		expect(panelUpdates.at(-1)).toEqual([]);
	});
});
