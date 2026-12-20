/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * Regression tests for upstream issue #22249: clicking options in the terminal
 * tool-approval dialog must toggle/select choices and respect arming & strictKeys.
 */
import { afterAll, describe, expect, it } from "bun:test";
import { createTestTerminal, type TestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import {
	type ApprovalChoice,
	ApprovalDialog,
	type ApprovalDialogOptions,
} from "../../../../src/ui/overlays/panels/approval-dialog";

const restoreTheme = currentTheme();
afterAll(() => setCurrentTheme(restoreTheme));

const GRANTS = [
	{ label: "Allow src/ this session", alwaysLabel: "Always allow src/" },
	{ label: "Allow this file this session", alwaysLabel: "Always allow this file" },
];

function rowOf(term: TestTerminal, needle: string): number {
	term.render();
	const row = term.screen().findIndex(line => line.includes(needle));
	expect(row).toBeGreaterThanOrEqual(0);
	return row;
}

function mountInTerminal(options: ApprovalDialogOptions = {}) {
	const answers: (ApprovalChoice | "deny")[] = [];
	const term = createTestTerminal(
		() => ({
			dock: (
				<ApprovalDialog
					prompt={"Allow tool: write\nPath: src/a.ts"}
					options={options}
					onApprove={choice => void answers.push(choice)}
					onDeny={() => void answers.push("deny")}
				/>
			),
		}),
		{ columns: 80, rows: 24 },
	);
	const click = (needle: string) => {
		const row = rowOf(term, needle);
		term.mouse({ row, col: 4, button: "left", action: "press", mods: [] });
	};
	return { term, answers, click };
}

describe("approval dialog mouse clicks (#22249)", () => {
	it("toggles Remember across sessions and approves the clicked grant with remember=true", () => {
		let now = 1_700_000_000_000;
		let timeoutResets = 0;
		const { term, answers, click } = mountInTerminal({
			grants: GRANTS,
			session: { label: "Approve for session" },
			timeout: 60_000,
			onTimeoutReset: () => {
				timeoutResets++;
			},
			now: () => now,
		});
		try {
			term.render();
			// Clicking Remember toggles immediately, updates grant labels, and resets the countdown.
			expect(term.screen().join("\n")).toContain("Allow src/ this session");
			click("Remember across sessions");
			term.render();
			expect(term.screen().join("\n")).toContain("Always allow src/");
			expect(timeoutResets).toBe(1);
			expect(answers).toEqual([]);

			// Before the arming delay passes, clicking an approve choice does not approve.
			click("Always allow src/");
			expect(answers).toEqual([]);

			// Once armed, clicking the grant approves with remember=true.
			now += 1_000;
			click("Always allow src/");
			expect(answers).toEqual([{ kind: "grant", index: 0, remember: true }]);
		} finally {
			term.dispose();
		}
	});

	it("approves Once and Session choices and denies on Deny click, including under strictKeys", () => {
		let now = 1_700_000_000_000;
		const first = mountInTerminal({
			grants: GRANTS,
			session: { label: "Approve for session" },
			strictKeys: true,
			now: () => now,
		});
		try {
			now += 1_000;
			first.click("Approve Once");
			expect(first.answers).toEqual([{ kind: "once" }]);
			first.click("Approve for session");
			expect(first.answers).toEqual([{ kind: "once" }, { kind: "session" }]);
			first.click("Deny");
			expect(first.answers).toEqual([{ kind: "once" }, { kind: "session" }, "deny"]);
		} finally {
			first.term.dispose();
		}
	});
});
