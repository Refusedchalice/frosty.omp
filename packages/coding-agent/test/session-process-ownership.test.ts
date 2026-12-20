import { expect, it } from "bun:test";
import {
	bashSessionTag,
	ownedTagged,
	parseBashServiceTag,
	withBashServiceTag,
} from "@oh-my-pi/pi-coding-agent/exec/session-processes";
import type { TaggedProcess } from "@oh-my-pi/pi-natives";

function proc(pid: number, startedAt: number, envValue?: string): TaggedProcess {
	return { pid, ppid: 1, sid: pid, startedAt, command: `cmd ${pid}`, ignoresHangup: false, stopped: false, envValue };
}

it("keeps its own jobs and adopts orphaned ones, but skips live owners and invalid tags", () => {
	const own = proc(10, 1000, `s1@${process.pid}`);
	const foreign = proc(11, 1000, "s1@4242");
	const orphan = proc(12, 1000, "s1@5151");
	const reused = proc(13, 1000, "s1@6161");
	const other = proc(14, 1000, `s2@${process.pid}`);
	const legacy = proc(15, 1000, "s1");
	const malformed = proc(16, 1000, "s1@abc");
	const ownService = proc(17, 1000, bashSessionTag("s1", "project/tmp/svc"));
	const emptyService = proc(18, 1000, `s1@${process.pid}#`);
	const foreignService = proc(19, 1000, "s1@4242#project/tmp/svc");
	const owners = [proc(4242, 500), proc(6161, 2000)];
	expect(
		ownedTagged(
			"s1",
			[own, foreign, orphan, reused, other, legacy, malformed, ownService, emptyService, foreignService],
			() => owners,
		),
	).toEqual([own, orphan, reused, ownService]);
	expect(parseBashServiceTag(ownService.envValue)).toBe("project/tmp/svc");
	expect(withBashServiceTag(own.envValue, "project/tmp/svc")).toBe(ownService.envValue);
	expect(parseBashServiceTag(own.envValue)).toBeUndefined();
});
