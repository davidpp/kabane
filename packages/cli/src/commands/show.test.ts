import { afterEach, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Planner, type Result, type Task, taskIdentity } from "@kabane/core";
import { Questions } from "@kabane/questions";
import { run } from "../main";

const unwrap = <T>(result: Result<T>): T => {
	if (!result.ok) throw result.error;
	return result.value;
};
const homes: string[] = [];
afterEach(() => {
	for (const home of homes.splice(0))
		rmSync(home, { recursive: true, force: true });
});

it("shows registered decisions through the real CLI entry and consumes multiple context pages", async () => {
	const home = mkdtempSync(join(tmpdir(), "kabane-show-"));
	homes.push(home);
	const env = { KABANE_HOME: home, KABANE_HARNESSES: "" };
	expect(
		(
			await run(
				["init", "--actor", "kabane://actor/human/test", "--device", "test"],
				env,
				home,
			)
		).exitCode,
	).toBe(0);
	const task = unwrap(
		await Planner.addTask(home, {
			title: "Show decisions",
			kind: "issue",
			description: "Keep ordinary detail",
		}),
	);
	const plain = await run(["show", task.id], env, home);
	expect(plain.exitCode).toBe(0);
	expect(plain.text).not.toContain("## Decisions");
	expect(plain.json).toMatchObject({ sections: {} });
	unwrap(
		await Questions.ask(home, {
			id: task.id,
			questions: [
				{
					question: "Which store?",
					choices: ["SQLite", "Remote"],
					recommended: "SQLite",
					why: "Offline first",
				},
				{ question: "Withdraw this" },
				...Array.from({ length: 8 }, (_, i) => ({
					question: `Long decision ${i}: ${"Details ".repeat(600)}`,
				})),
			],
		}),
	);
	unwrap(
		await Questions.answer(home, {
			question: `${task.shortId}:1`,
			answer: "SQLite",
			reasoning: "Local",
		}),
	);
	unwrap(
		await Questions.answer(home, {
			question: `${task.shortId}:2`,
			withdraw: true,
			reasoning: "Obsolete",
		}),
	);
	const shown = await run(["show", task.id], env, home);
	expect(shown.exitCode).toBe(0);
	expect(shown.text).toContain("Keep ordinary detail");
	expect(shown.text).toContain(
		"Which store? (choices only) → SQLite (kabane://actor/human/test, Local)",
	);
	expect(shown.text).not.toContain("Withdraw this");
	expect(shown.text).toContain("Long decision 7:");
	expect(shown.text.match(/## Decisions/g)).toHaveLength(1);
	const sections = (shown.json as { sections: Record<string, string> })
		.sections;
	expect(Object.keys(sections)).toEqual(["questions.decisions"]);
	expect(shown.text).toContain(sections["questions.decisions"] ?? "missing");
});

it("prints a lifted kind's latest entry as its section, and not a second time under Comments", async () => {
	const home = mkdtempSync(join(tmpdir(), "kabane-show-"));
	homes.push(home);
	const env = { KABANE_HOME: home, KABANE_HARNESSES: "" };
	const kabane = (argv: string[]) => run(argv, env, home);
	expect(
		(
			await kabane([
				"init",
				"--actor",
				"kabane://actor/human/test",
				"--device",
				"test",
			])
		).exitCode,
	).toBe(0);
	const task = unwrap(
		await Planner.addTask(home, { title: "Find the limits", kind: "issue" }),
	);
	await kabane(["comment", task.id, "Check the paid tier too."]);
	for (const body of ["First findings.", "Three findings."])
		await kabane(["comment", task.id, body, "--kind", "handoff"]);

	const shown = await kabane(["show", task.id]);
	expect(shown.exitCode).toBe(0);
	const {
		task: shownTask,
		sections,
		comments,
	} = shown.json as {
		task: Task;
		sections: Record<string, string>;
		comments: { kind: string; parent: unknown }[];
	};
	expect(Object.keys(sections)).toEqual(["handoff.latest"]);
	expect(sections["handoff.latest"]).toContain("Three findings.");
	expect(sections["handoff.latest"]).toContain(
		"1 earlier handoff entry on record.",
	);
	expect(shown.text).toContain(sections["handoff.latest"] ?? "missing");
	expect(shown.text).toContain("Check the paid tier too.");
	expect(shown.text).not.toContain("First findings.");
	expect(shown.text.match(/Three findings\./g)).toHaveLength(1);
	for (const comment of comments)
		expect(comment.parent).toEqual(taskIdentity(shownTask));
	// --json keeps the whole timeline: the record, not the view.
	expect(comments.map((c) => c.kind)).toEqual([
		"comment",
		"handoff",
		"handoff",
	]);
});
