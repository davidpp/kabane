import { describe, expect, it } from "bun:test";
import type { Task } from "@kabane/core";
import { LoopActivity } from "./activity";
import { LoopPlan } from "./plan";
import { RunSteps } from "./steps";
import { RunStore } from "./store";

// A finished review run as run.json holds it, its names and ids made up: two review sessions after
// triage, the fixer, a subtask filed during the review and claimed while the fixer worked, five
// rechecks, three gate passes and the branch kept for review.
const claim = (
	lane: string,
	startedAt: string,
	endedAt: string | undefined,
	extra: Record<string, unknown> = {},
) => ({
	taskId: "01PARENT",
	shortId: "PROJ-5",
	harness: "codex",
	lane,
	sessionId: `s-${lane}`,
	startedAt: `2026-11-20T${startedAt}.000Z`,
	...(endedAt
		? { endedAt: `2026-11-20T${endedAt}.000Z`, outcome: "done" }
		: {}),
	continuations: 0,
	...extra,
});

const pass = (at: string) => ({
	at: `2026-11-20T${at}.000Z`,
	results: ["check", "test", "build"].map((name) => ({
		name,
		command: `bun run ${name}`,
		ok: true,
		exit: 0,
		ms: 4000,
		tail: "",
	})),
	ok: true,
	tree: `tree-${at}`,
});

const RECHECKS = {
	functional: ["01F1", "01F2"],
	quality: ["01F3"],
	docs: ["01F4", "01F5"],
	architecture: ["01F6"],
	design: ["01F7", "01F8"],
} as const;

const RUN_JSON = {
	version: 1,
	id: "PROJ-5-run",
	parentId: "01PARENT",
	parentShortId: "PROJ-5",
	projectDir: "/repo",
	worktree: "/home/.kabane/loops/PROJ-5-run/worktree",
	branch: "proj-5-reader",
	base: { branch: "main", sha: "abc123" },
	config: {
		implementer: "claude",
		gates: {
			check: "bun run check",
			test: "bun run test",
			build: "bun run build",
		},
		lenses: ["functional", "quality", "docs", "architecture", "design"],
		recheck: true,
		review: { mode: "triage", tier: "fast" },
		verifier: "codex",
		land: "none",
		budget: { concurrency: 2, continuations: 3, currency: "USD" },
	},
	status: "completed",
	exit: { reason: "plan-done", detail: "6 findings left open for a human" },
	createdAt: "2026-11-20T08:35:00.000Z",
	startedAt: "2026-11-20T08:36:11.000Z",
	endedAt: "2026-11-20T09:23:03.000Z",
	claims: [
		claim("triage", "08:36:18", "08:36:32", { triage: true }),
		claim("functional+quality+architecture-lens", "08:36:32", "08:42:30", {
			lenses: ["functional", "quality", "architecture"],
		}),
		claim("docs+design-lens", "08:36:32", "08:43:41", {
			lenses: ["docs", "design"],
		}),
		claim("fixer", "08:43:41", "09:10:39", {
			harness: "claude",
			fixer: true,
			head: "def456",
			findings: Object.values(RECHECKS).flat(),
		}),
		claim("PROJ-41", "09:10:20", "09:12:22", {
			taskId: "01P41",
			shortId: "PROJ-41",
			harness: "claude",
		}),
		...Object.entries(RECHECKS).map(([lens, findings], index) =>
			claim(
				`${lens}-recheck`,
				index < 2 ? "09:12:28" : index < 4 ? "09:15:39" : "09:18:52",
				index < 2 ? "09:15:39" : index < 4 ? "09:18:52" : "09:23:03",
				{ recheck: lens, findings },
			),
		),
	],
	usage: {
		"s-fixer": { used: 1, size: 10, cost: { amount: 16.174, currency: "USD" } },
		"s-PROJ-41": {
			used: 1,
			size: 10,
			cost: { amount: 1.324, currency: "USD" },
		},
	},
	continuationsUsed: 0,
	inboxRead: 0,
	steering: { paused: false, skipped: [], next: [] },
	gateRuns: [pass("08:36:10"), pass("09:12:22"), pass("09:23:03")],
	review: {
		groups: [
			{
				lenses: ["functional", "quality", "architecture"],
				tier: "frontier",
				reason: "one code path",
			},
			{ lenses: ["docs", "design"], reason: "reader-facing" },
		],
		skipped: [],
	},
};

const finished = (over: Record<string, unknown> = {}): RunStore.Run =>
	RunStore.RunSchema.parse({ ...RUN_JSON, ...over });

const task = (
	id: string,
	state: Task["state"],
	tags: string[],
	createdAt: string,
): Task =>
	({
		id,
		shortId: id.replace(/^01/, "PROJ-"),
		title: `the ${id} title`,
		kind: "issue",
		state,
		tags,
		createdAt: `2026-11-20T${createdAt}.000Z`,
	}) as Task;

const finding = (
	id: string,
	lens: string,
	state: Task["state"],
	at = "08:40:00",
) => task(id, state, ["finding", "p1", lens], at);

// The parent's children once the run is over: the subtask done; of the findings the rechecks were
// given, three reopened; three more filed by the rechecks.
const CHILDREN: Task[] = [
	task("01P41", "done", [], "08:50:00"),
	finding("01F1", "functional", "next"),
	finding("01F2", "functional", "done"),
	finding("01F3", "quality", "next"),
	finding("01F4", "docs", "done"),
	finding("01F5", "docs", "next"),
	finding("01F6", "architecture", "done"),
	finding("01F7", "design", "done"),
	finding("01F8", "design", "done"),
	finding("01N1", "architecture", "next", "09:16:30"),
	finding("01N2", "docs", "next", "09:17:00"),
	finding("01N3", "design", "next", "09:20:00"),
];
const NODES = CHILDREN.map((t) => LoopPlan.node(t, []));
const NOW = new Date("2026-11-20T09:25:00.000Z");

const row = (step: { name: string; state: string; result?: string }) =>
	`${step.state} ${step.name}${step.result ? ` · ${step.result}` : ""}`;

describe("RunSteps", () => {
	it("a finished run's map: every step done in order, landing last, each with its result", () => {
		const steps = RunSteps.of(finished(), NODES, NOW);
		expect(steps.map(row)).toEqual([
			"done implement · 1 of 1 done",
			"done gates · check·test·build · 3 passes · 36s gate time",
			"done triage · 2 review sessions",
			"done review · 8 findings filed",
			// The three a recheck reopened were settled by the fixer all the same.
			"done fixer · 8 settled",
			"done recheck · 5 confirmed · 3 reopened · 3 filed",
			"done land · none: kept for review",
		]);
		expect(steps.map((s) => s.durationMs)).toEqual([
			122_000,
			undefined,
			14_000,
			429_000,
			1_618_000,
			635_000,
			undefined,
		]);
		const recheck = steps.find((s) => s.name === "recheck");
		expect(recheck?.sessions?.map((s) => [s.name, s.lane, s.result])).toEqual([
			["functional", "functional-recheck", "1 confirmed · 1 reopened"],
			["quality", "quality-recheck", "0 confirmed · 1 reopened"],
			["docs", "docs-recheck", "1 confirmed · 1 reopened · 1 filed"],
			[
				"architecture",
				"architecture-recheck",
				"1 confirmed · 0 reopened · 1 filed",
			],
			["design", "design-recheck", "2 confirmed · 0 reopened · 1 filed"],
		]);
	});

	it("lists what the run left: the findings reopened or filed, then the branch it kept", () => {
		expect(RunSteps.left(finished(), NODES)).toEqual([
			{
				taskId: "01F1",
				taskShortId: "PROJ-F1",
				how: "reopened by functional",
				reason: "the 01F1 title",
			},
			{
				taskId: "01F3",
				taskShortId: "PROJ-F3",
				how: "reopened by quality",
				reason: "the 01F3 title",
			},
			{
				taskId: "01F5",
				taskShortId: "PROJ-F5",
				how: "reopened by docs",
				reason: "the 01F5 title",
			},
			{
				taskId: "01N1",
				taskShortId: "PROJ-N1",
				how: "filed by architecture",
				reason: "the 01N1 title",
			},
			{
				taskId: "01N2",
				taskShortId: "PROJ-N2",
				how: "filed by docs",
				reason: "the 01N2 title",
			},
			{
				taskId: "01N3",
				taskShortId: "PROJ-N3",
				how: "filed by design",
				reason: "the 01N3 title",
			},
			{ how: "branch proj-5-reader", reason: "land: none" },
		]);
		// A landed branch is not left; a live run has left nothing yet.
		expect(
			RunSteps.left(
				finished({
					landing: {
						at: "2026-11-20T09:24:00.000Z",
						ok: true,
						summary: "merged",
					},
				}),
				NODES,
			).some((item) => item.how.startsWith("branch")),
		).toBe(false);
		expect(RunSteps.left(finished({ status: "running" }), NODES)).toEqual([]);
	});

	it("mid-run: the live step and its sessions run, a recheck waiting for a slot is listed, and the land is to come", () => {
		const claims = RUN_JSON.claims
			.map((c) =>
				c.lane === "docs-recheck" || c.lane === "architecture-recheck"
					? { ...c, endedAt: undefined, outcome: undefined }
					: c,
			)
			.filter((c) => c.lane !== "design-recheck");
		const live = finished({
			status: "running",
			exit: undefined,
			endedAt: undefined,
			claims,
			gateRuns: RUN_JSON.gateRuns.slice(0, 2),
		});
		const open = NODES.filter(
			(n) => !["01N1", "01N2", "01N3"].includes(n.task.id),
		);
		const steps = RunSteps.of(live, open, NOW);
		expect(steps.map(row)).toEqual([
			"done implement · 1 of 1 done",
			"done gates · check·test·build · 2 passes · 24s gate time",
			"done triage · 2 review sessions",
			"done review · 8 findings filed",
			"done fixer · 8 settled",
			"running recheck · 2 of 5 done · 2 live",
			"pending land · none: the branch stays for review",
		]);
		const recheck = steps.find((s) => s.name === "recheck");
		expect(recheck?.startedAt).toBe("2026-11-20T09:12:28.000Z");
		expect(recheck?.durationMs).toBeUndefined();
		expect(
			recheck?.sessions?.map((s) => `${s.state} ${s.name} · ${s.result ?? ""}`),
		).toEqual([
			"done functional · 1 confirmed · 1 reopened",
			"done quality · 0 confirmed · 1 reopened",
			"running docs · 2 findings",
			"running architecture · 1 finding",
			"pending design · 2 findings · waits for a slot",
		]);
		expect(RunSteps.current(steps)?.name).toBe("recheck");
	});

	it("implement is live again when a subtask filed during the review is claimed beside the fixer", () => {
		const claims = RUN_JSON.claims
			.slice(0, 5)
			.map((c) =>
				c.lane === "fixer" || c.lane === "PROJ-41"
					? { ...c, endedAt: undefined, outcome: undefined }
					: c,
			);
		const live = finished({
			status: "running",
			exit: undefined,
			endedAt: undefined,
			claims,
		});
		const nodes = [
			LoopPlan.node(task("01P41", "in_progress", [], "08:50:00"), []),
			...NODES.slice(1, 9),
		];
		const steps = RunSteps.of(live, nodes, NOW);
		expect(
			steps.filter((s) => s.state === "running").map((s) => s.name),
		).toEqual(["implement", "fixer"]);
		expect(steps.find((s) => s.name === "implement")?.result).toBe(
			"0 of 1 done · 1 live",
		);
		expect(RunSteps.current(steps)?.name).toBe("fixer");
	});

	it("puts the review's size before its plan on the triage step", () => {
		const run = finished({
			reviewSize: { size: "large", reasons: ["1205 lines in 57 files"] },
		});
		const triage = RunSteps.of(run, NODES, NOW).find(
			(s) => s.name === "triage",
		);
		expect(triage && row(triage)).toBe(
			"done triage · sized large · 2 review sessions",
		);
	});

	it("a lens triage skipped counts as reviewed, never as pending", () => {
		const skipped = finished({
			config: {
				...RUN_JSON.config,
				lenses: ["functional", "quality"],
				recheck: false,
			},
			claims: [
				claim("triage", "08:36:18", "08:36:32", { triage: true }),
				claim("functional-lens", "08:36:32", "08:40:00", {
					lenses: ["functional"],
				}),
			],
			review: {
				groups: [{ lenses: ["functional"], reason: "the code" }],
				skipped: [{ lens: "quality", reason: "no code style change" }],
			},
		});
		const review = RunSteps.of(skipped, [], NOW).find(
			(s) => s.name === "review",
		);
		expect(review?.state).toBe("done");
		expect(
			review?.sessions?.map((s) => `${s.state} ${s.name} · ${s.result}`),
		).toEqual([
			"done functional · 0 findings filed",
			"done quality · skipped · no code style change",
		]);
	});

	it("a run that does not triage: its one lens's review is done once its session is", () => {
		const single = finished({
			config: { ...RUN_JSON.config, lenses: ["functional"], recheck: false },
			claims: [
				claim("functional-lens", "08:36:32", "08:40:00", {
					lenses: ["functional"],
				}),
			],
			review: undefined,
		});
		const steps = RunSteps.of(single, [], NOW);
		expect(steps.map((s) => `${s.state} ${s.name}`)).toEqual([
			"pending implement",
			"done gates",
			"done review",
			"done fixer",
			"done land",
		]);
		const live = finished({
			status: "running",
			exit: undefined,
			endedAt: undefined,
			config: single.config,
			review: undefined,
			claims: [
				claim("functional-lens", "08:36:32", undefined, {
					lenses: ["functional"],
				}),
			],
		});
		expect(
			RunSteps.of(live, [], NOW).find((s) => s.name === "review")?.state,
		).toBe("running");
	});

	it("a step the run stopped in reads stopped, and one it never reached stays to come", () => {
		const stopped = finished({
			status: "stopped",
			exit: { reason: "stop-requested" },
			claims: [
				claim("PROJ-41", "08:36:18", undefined, {
					taskId: "01P41",
					shortId: "PROJ-41",
				}),
			],
			gateRuns: [],
			review: undefined,
		});
		const nodes = [
			LoopPlan.node(task("01P41", "in_progress", [], "08:30:00"), []),
		];
		expect(
			RunSteps.of(stopped, nodes, NOW).map((s) => `${s.state} ${s.name}`),
		).toEqual([
			"stopped implement",
			"pending gates",
			"pending triage",
			"pending review",
			"pending fixer",
			"pending recheck",
			"pending land",
		]);
	});

	it("a failed session's row is the harness's words: its ✗ already says error", () => {
		const paused = finished({
			status: "running",
			endedAt: undefined,
			claims: [
				claim("PROJ-41", "08:36:18", "08:36:19", {
					taskId: "01P41",
					shortId: "PROJ-41",
					outcome: "error",
					detail:
						"Internal error: You've hit your weekly limit · resets 2pm\n[adapter] session prompt failed",
				}),
			],
			gateRuns: [],
			review: undefined,
		});
		const nodes = [LoopPlan.node(task("01P41", "next", [], "08:30:00"), [])];
		expect(RunSteps.of(paused, nodes, NOW)[0]?.sessions?.[0]).toMatchObject({
			state: "failed",
			result: "You've hit your weekly limit · resets 2pm",
		});
	});
});

describe("RunSteps.cause", () => {
	it("drops the JSON-RPC class only when the harness's words follow it", () => {
		expect(RunSteps.cause("Internal error: quota\n[adapter] stderr")).toBe(
			"quota",
		);
		expect(RunSteps.cause("Internal error: ")).toBe("Internal error: ");
	});
});

describe("RunSteps after the branch was pruned", () => {
	it("no longer leaves the branch to the human, and the landing says it went", () => {
		const after = { worktree: "pruned" } as const;
		expect(
			RunSteps.left(finished(), NODES, after).some((item) =>
				item.how.startsWith("branch"),
			),
		).toBe(false);
		expect(RunSteps.of(finished(), NODES, NOW, after).at(-1)?.result).toBe(
			"none: kept for review, since merged and removed",
		);
	});

	it("says only that the worktree is missing when nothing recorded a prune, and still leaves the branch", () => {
		const after = { worktree: "missing" } as const;
		expect(
			RunSteps.left(finished(), NODES, after).find((item) =>
				item.how.startsWith("branch"),
			)?.reason,
		).toEndWith("worktree missing");
		expect(RunSteps.of(finished(), NODES, NOW, after).at(-1)?.result).toBe(
			"none: kept for review · worktree missing",
		);
	});
});

describe("RunSteps with concurrent gate passes", () => {
	it("keeps a subtask's red pass when another subtask's pass ends green after it", () => {
		const red = {
			...pass("09:00:00"),
			taskId: "01P41",
			ok: false,
			results: [
				{
					name: "test",
					command: "bun test",
					ok: false,
					exit: 1,
					ms: 30_000,
					tail: "",
				},
			],
		};
		const green = { ...pass("09:00:01"), taskId: "01P42" };
		const live = finished({
			status: "running",
			exit: undefined,
			endedAt: undefined,
			gateRuns: [red, green],
		});
		const gates = RunSteps.of(live, NODES, NOW).find((s) => s.name === "gates");
		expect(`${gates?.state} · ${gates?.result}`).toBe(
			"failed · test red for PROJ-41",
		);
		const retried = finished({
			status: "running",
			exit: undefined,
			endedAt: undefined,
			gateRuns: [red, green, { ...pass("09:05:00"), taskId: "01P41" }],
		});
		expect(
			RunSteps.of(retried, NODES, NOW).find((s) => s.name === "gates")?.state,
		).toBe("done");
	});
});

describe("RunSteps with a recheck retried", () => {
	it("reads the lens's latest attempt for the step and its totals, and still lists both", () => {
		const retried = finished({
			claims: [
				...RUN_JSON.claims.slice(0, 3),
				claim("fixer", "08:43:41", "09:10:39", {
					harness: "claude",
					fixer: true,
					head: "def456",
					findings: ["01F1", "01F2"],
				}),
				{
					...claim("functional-recheck", "09:12:28", "09:13:00", {
						recheck: "functional",
						findings: ["01F1", "01F2"],
					}),
					outcome: "interrupted",
				},
				claim("functional-recheck#2", "09:13:10", "09:15:39", {
					recheck: "functional",
					findings: ["01F1", "01F2"],
				}),
			],
		});
		const recheck = RunSteps.of(retried, NODES, NOW).find(
			(s) => s.name === "recheck",
		);
		expect(recheck?.state).toBe("done");
		expect(recheck?.result).toBe("1 confirmed · 1 reopened · 0 filed");
		expect(recheck?.sessions?.map((s) => `${s.state} ${s.name}`)).toEqual([
			"stopped functional",
			"done functional#2",
		]);
	});
});

describe("RunSteps of a run whose runner died", () => {
	it("leaves no step running: the fixer it was in, and a gate pass and a landing it cut short", () => {
		const died = finished({
			status: "failed",
			exit: { reason: "runner-died", detail: "runner pid 7 exited" },
			claims: [
				...RUN_JSON.claims.slice(0, 3),
				claim("fixer", "08:43:41", undefined, {
					harness: "claude",
					fixer: true,
					findings: ["01F1"],
				}),
			],
			gating: ["PROJ-5"],
			landingFrom: "abc123",
			config: { ...RUN_JSON.config, land: "pr" },
		});
		const steps = RunSteps.of(died, NODES, NOW);
		expect(steps.filter((s) => s.state === "running")).toEqual([]);
		expect(
			steps
				.filter((s) => ["gates", "fixer", "land"].includes(s.name))
				.map((s) => `${s.state} ${s.name} · ${s.result ?? ""}`),
		).toEqual([
			"failed gates · cut short for PROJ-5",
			"failed fixer · 0 settled",
			"failed land · pr: cut short",
		]);
		const fixer = steps.find((s) => s.name === "fixer");
		expect(fixer?.startedAt).toBeUndefined();
		expect(fixer?.sessions?.[0]?.state).toBe("stopped");
	});
});

describe("LoopActivity.card", () => {
	it("carries the steps and what is left, and leaves out an empty left list", () => {
		const card = LoopActivity.card(finished(), NODES, NOW);
		expect(card.steps?.map((s) => s.name)).toEqual([
			"implement",
			"gates",
			"triage",
			"review",
			"fixer",
			"recheck",
			"land",
		]);
		expect(card.left?.length).toBe(7);
		const landed = LoopActivity.card(
			finished({
				landing: {
					at: "2026-11-20T09:24:00.000Z",
					ok: true,
					summary: "merged",
				},
			}),
			[],
			NOW,
		);
		expect("left" in landed).toBe(false);
	});
});

describe("RunSteps' spend fact", () => {
	const spendOf = (run: RunStore.Run) =>
		RunSteps.facts(run).find((fact) => fact.label === "spend")?.value;
	const priced = (amount: number) => ({
		used: 1,
		size: 10,
		cost: { amount, currency: "USD" },
	});

	it("names the harnesses whose sessions priced nothing beside what the others spent", () => {
		expect(spendOf(finished())).toBe("$17.50 (codex unpriced)");
	});

	it("tells a spend nobody priced from a measured zero", () => {
		expect(spendOf(finished({ usage: {} }))).toBe(
			"unknown (codex·claude unpriced)",
		);
		const claims = finished().claims.filter((c) => c.harness === "claude");
		expect(
			spendOf(
				finished({
					claims,
					usage: Object.fromEntries(
						claims.map((c) => [c.sessionId, priced(0)]),
					),
				}),
			),
		).toBe("$0.00");
		expect(spendOf(finished({ claims: [], usage: {} }))).toBe("$0.00");
	});

	it("waits for a live session to report before calling it unpriced", () => {
		const live = (claims: unknown[], usage = {}) =>
			finished({
				status: "running",
				endedAt: undefined,
				exit: undefined,
				claims,
				usage,
			});
		const going = claim("next", "09:00:00", undefined, { harness: "claude" });
		expect(spendOf(live([going]))).toBe("unknown");
		const ended = claim("fixer", "08:43:41", "09:10:39", { harness: "claude" });
		expect(spendOf(live([ended, going], { "s-fixer": priced(3.1) }))).toBe(
			"$3.10",
		);
	});

	it("keeps the limit after the amount", () => {
		const limited = finished({
			config: {
				...RUN_JSON.config,
				budget: { ...RUN_JSON.config.budget, spend: 20 },
			},
		});
		expect(spendOf(limited)).toBe("$17.50 of $20.00 (codex unpriced)");
	});
});
