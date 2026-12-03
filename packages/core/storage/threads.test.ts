import { afterEach, expect, it, setSystemTime } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withDb } from "../runtime";
import { ThreadAttr } from "../schemas";
import { taskOf } from "../task-output";
import { configureTestRuntime } from "../testing";
import { Planner } from "./index";
import { RecordWrite } from "./record-write";

const bases: string[] = [];

afterEach(() => {
	setSystemTime();
	configureTestRuntime();
	for (const base of bases) rmSync(base, { recursive: true, force: true });
	bases.length = 0;
});

const must = <T>(
	result: { ok: true; value: T } | { ok: false; error: Error },
): T => {
	if (!result.ok) throw result.error;
	return result.value;
};

const as = (actor: string) => configureTestRuntime({ actor: () => actor });

/** Threads with every attribute core declares, edited by two writers over time. */
const seed = async (): Promise<string> => {
	const base = mkdtempSync(join(tmpdir(), "planner-threads-"));
	bases.push(base);
	must(await Planner.init(base));
	setSystemTime(new Date("2026-11-01T10:00:00.000Z"));
	as("kabane://actor/human/ann");
	const parent = must(
		await Planner.addTask(base, {
			title: "Ship the parser",
			kind: "issue",
			state: "next",
			priority: "high",
			assignee: "claude",
			tags: ["parser", "tier:fast"],
			description: "The parent.",
			scopeUri: "acme",
		}),
	);
	must(
		await Planner.addTask(base, {
			title: "Write the lexer",
			parentTaskId: parent.id,
			deadline: "2026-12-01",
			priority: "urgent",
		}),
	);
	must(
		await Planner.addTask(base, {
			title: "Renew the domain",
			state: "next",
			deferUntil: "2027-03-01T00:00:00.000Z",
		}),
	);
	must(await Planner.addTask(base, { title: "Defaults only" }));
	must(
		await Planner.addTask(base, { title: "Sensor offline", kind: "signal" }),
	);
	must(
		await Planner.addTask(base, {
			title: "Found by an agent",
			kind: "issue",
			needsReview: true,
			confidence: 0.75,
			context: "@computer",
			scopeRefs: [{ scopeUri: "kabane://scope/other", role: "related" }],
			provenance: {
				source: "ai",
				sourceId: "x-1",
				sourceUrl: "https://example.com/x/1",
				discoveredAt: "2026-10-01T00:00:00.000Z",
				discoveredBy: "codex",
			},
		}),
	);
	const edited = must(
		await Planner.addTask(base, {
			title: "Edited later",
			priority: "low",
			projectId: "proj-x",
			deadline: "2026-12-24",
		}),
	);
	const gone = must(await Planner.addTask(base, { title: "Deleted" }));
	must(
		await Planner.addTask(base, {
			title: "Under the deleted",
			parentTaskId: gone.id,
		}),
	);

	setSystemTime(new Date("2026-11-02T10:00:00.000Z"));
	as("kabane://actor/agent/codex");
	must(
		await Planner.updateTask(base, edited.id, {
			state: "in_progress",
			assignee: "codex",
			deadline: "2027-01-15",
			projectId: null,
		}),
	);
	setSystemTime(new Date("2026-11-03T10:00:00.000Z"));
	as("kabane://actor/human/ann");
	must(
		await Planner.updateTask(base, edited.id, {
			needsReview: true,
			verification: { status: "pending", notes: "check it" },
			tags: ["a", "b"],
		}),
	);
	must(await Planner.updateTask(base, parent.id, { state: "done" }));
	must(await Planner.deleteTask(base, gone.id));
	return base;
};

it("reads each thread as the task the tasks view gives, key for key and in order", async () => {
	const base = await seed();
	const tasks = must(
		await Planner.queryTasks(base, {
			includeClosed: true,
			includeDeferred: true,
		}),
	);
	const threads = must(
		await Planner.queryThreads(base, {
			includeClosed: true,
			includeDeferred: true,
		}),
	);
	expect(threads.map(({ id }) => id)).toEqual(tasks.map(({ id }) => id));
	expect(tasks.map(({ title }) => title)).not.toContain("Under the deleted");
	expect(JSON.stringify(threads.map(taskOf), null, 1)).toBe(
		JSON.stringify(tasks, null, 1),
	);
	for (const task of tasks) {
		const thread = must(await Planner.getThread(base, task.shortId ?? ""));
		expect(thread && JSON.stringify(taskOf(thread))).toBe(JSON.stringify(task));
	}
});

it("selects, orders and searches as the task reads do", async () => {
	const base = await seed();
	for (const query of [
		{},
		{ orderBy: "priority" as const, orderDir: "asc" as const },
		{ orderBy: "deadline" as const },
		{ tag: "a", includeClosed: true },
		{ needsReview: true },
		{ stateless: true },
		{ priority: "urgent" as const, limit: 1 },
	]) {
		const tasks = must(await Planner.queryTasks(base, query));
		const threads = must(await Planner.queryThreads(base, query));
		expect(threads.map(taskOf)).toEqual(tasks);
	}
	const found = must(await Planner.searchTasks(base, "parser"));
	expect(must(await Planner.searchThreads(base, "parser")).map(taskOf)).toEqual(
		found,
	);
	const ids = [...found.map(({ id }) => id), "missing"];
	expect(must(await Planner.getThreads(base, ids)).map(taskOf)).toEqual(
		must(await Planner.getTasks(base, ids)),
	);
});

it("keeps an attribute core declares nothing about, and gives declared ones their defaults", async () => {
	const base = await seed();
	const [plain] = must(await Planner.searchThreads(base, "Defaults"));
	expect(plain && ThreadAttr.priority(plain)).toBe("normal");
	expect(plain && ThreadAttr.tags(plain)).toEqual([]);
	expect(plain && ThreadAttr.needsReview(plain)).toBe(false);
	expect(plain?.attributes.evidence).toBeUndefined();
	must(
		await withDb(base, (db) =>
			RecordWrite.setAttribute(db, plain?.id ?? "", "estimate", "3"),
		),
	);
	const estimated = must(await Planner.getThread(base, plain?.id ?? ""));
	expect(estimated?.attributes.estimate).toBe("3");
	const edited = must(await Planner.searchThreads(base, "Edited"))[0];
	expect(edited?.attributes.project_id).toBeUndefined();
	expect(edited?.updatedBy).toBe("kabane://actor/human/ann");
	expect(must(await Planner.getThread(base, "missing"))).toBeNull();
});

it.each([
	["tags", "["],
	["tags", '"not an array"'],
	["verification", "{"],
	["scope_refs", "{"],
])("returns a storage error for invalid %s JSON %s", async (key, value) => {
	const base = await seed();
	const [plain] = must(await Planner.searchThreads(base, "Defaults"));
	if (!plain) throw new Error("missing seeded thread");
	must(
		await withDb(base, (db) =>
			RecordWrite.setAttribute(db, plain.id, key, value),
		),
	);
	const result = await Planner.getThread(base, plain.id);
	expect(result.ok).toBe(false);
	if (!result.ok) expect(result.error.message).toContain(key);
});
