import { afterEach, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Planner, taskIdentity, type Result } from "@kabane/core";
import type { Outcome } from "@kabane/extension";
import { type QuestionView, Questions } from "@kabane/questions";
import { Registry } from "@kabane/registry";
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

const device = async () => {
	const home = mkdtempSync(join(tmpdir(), "kabane-questions-"));
	homes.push(home);
	const env = { KABANE_HOME: home, KABANE_HARNESSES: "" };
	const init = await run(
		["init", "--actor", "kabane://actor/human/test", "--device", "test"],
		env,
		home,
	);
	expect(init.exitCode).toBe(0);
	return { home, kabane: (argv: string[]) => run(argv, env, home) };
};
const page = (outcome: Outcome) =>
	outcome.json as {
		items: QuestionView[];
		hasMore: boolean;
		nextCursor?: string;
	};

it("kabane done withdraws the issue's open questions, and reopening leaves them withdrawn", async () => {
	const { home, kabane } = await device();
	const task = unwrap(
		await Planner.addTask(home, { title: "Ship it", kind: "issue" }),
	);
	unwrap(
		await Questions.ask(home, {
			id: task.id,
			questions: [{ question: "Before shipping?" }],
		}),
	);
	expect((await kabane(["done", task.shortId ?? task.id])).exitCode).toBe(0);
	expect((await kabane(["questions", task.shortId ?? task.id])).text).toBe(
		"No questions found.",
	);
	expect(
		(await kabane(["edit", task.shortId ?? task.id, "--state", "next"]))
			.exitCode,
	).toBe(0);
	const all = await kabane(["questions", task.shortId ?? task.id, "--all"]);
	expect(page(all).items.map((q) => [q.status, q.reasoning])).toEqual([
		["withdrawn", "issue closed"],
	]);
});

it("lists questions across scopes with the same parent identity as concise list", async () => {
	const { home, kabane } = await device();
	for (const scopeUri of ["scope-one", "scope-two"]) {
		unwrap(
			await Registry.publish(home, scopeUri, {
				name: "signal",
				label: "Signal",
			}),
		);
		unwrap(
			await Planner.addTask(home, {
				title: "Signal " + scopeUri,
				kind: "signal",
				scopeUri,
			}),
		);
		const issue = unwrap(
			await Planner.addTask(home, {
				title: "Review " + scopeUri,
				kind: "issue",
				scopeUri,
				assignee: "codex",
			}),
		);
		unwrap(
			await Questions.ask(home, {
				id: issue.id,
				questions: [{ question: "Proceed?" }],
			}),
		);
	}
	const questions = page(await kabane(["questions", "--json"]));
	expect(questions.hasMore).toBe(false);
	expect(questions.items.map((q) => q.scopeUri).sort()).toEqual([
		"kabane://scope/scope-one",
		"kabane://scope/scope-two",
	]);
	for (const q of questions.items) {
		const parent = unwrap(await Planner.getTask(home, q.taskId));
		if (!parent) throw new Error("Parent missing");
		expect(q.parent).toEqual(taskIdentity(parent));
		expect(q.kind).toBe(parent.kind);
		expect(q.assignee).toBe(parent.assignee);
		expect(q.id).not.toBe(parent.id);
	}
	const signals = await kabane([
		"list",
		"--kind",
		"signal",
		"--all",
		"--format",
		"concise",
		"--json",
	]);
	expect(signals.json).toMatchObject({
		items: expect.arrayContaining(
			questions.items.map((q) =>
				expect.objectContaining({
					scopeUri: q.scopeUri,
					kind: "signal",
					createdAt: expect.any(String),
					updatedAt: expect.any(String),
				}),
			),
		),
	});
	const listed = await kabane(["list", "--format", "concise", "--json"]);
	expect(listed.json).toMatchObject({
		items: expect.arrayContaining(questions.items.map((q) => q.parent)),
	});
});
