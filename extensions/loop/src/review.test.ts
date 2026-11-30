import { afterEach, beforeEach, describe, expect, it } from "bun:test";
// The review plan triage answers, normalized, and the runner that triages before its lenses,
// on a disposable tracker and a real git repository. An inline ACP subprocess stands in for the
// model: a triage prompt is answered with the plan the test writes, any other prompt ends its turn.
import "@kabane/core/testing";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Planner, type Task } from "@kabane/core";
import { GitFixture } from "@kabane/core/git-fixture";
import { LoopConfig } from "./config";
import { Review } from "./review";
import { Runner } from "./runner";
import { Steering } from "./steering";
import { RunStore } from "./store";
import { TestHarnesses } from "./test-harnesses";
import { testHost } from "./test-host";

const LENSES: Review.Lens[] = [
	{ name: "functional", always: true },
	{ name: "quality", applies: "any code change", always: false },
	{ name: "docs", applies: "docs/ and READMEs", always: false },
	{
		name: "compat",
		applies: "persisted data, interfaces, config",
		always: false,
	},
];
const TIERS = ["frontier", "balanced", "fast"];

const answered = (plan: unknown, prose = "Here is the plan."): string =>
	`${prose}\n\n\`\`\`json\n${JSON.stringify(plan)}\n\`\`\``;

const decide = (summary: string) =>
	Review.decide({ outcome: "done", summary }, LENSES, TIERS);

describe("Review.decide", () => {
	it("takes a good plan as answered: its groups at their tiers, its skips, each with its reason", () => {
		const decided = decide(
			answered({
				groups: [
					{
						lenses: ["functional", "quality"],
						tier: "balanced",
						reason: "one code path",
					},
					{ lenses: ["docs"], reason: "README changed" },
				],
				skipped: [{ lens: "compat", reason: "no persisted data in the diff" }],
			}),
		);
		expect(decided).toEqual({
			plan: {
				groups: [
					{
						lenses: ["functional", "quality"],
						tier: "balanced",
						reason: "one code path",
					},
					{ lenses: ["docs"], reason: "README changed" },
				],
				skipped: [{ lens: "compat", reason: "no persisted data in the diff" }],
			},
			notes: [],
		});
		expect(Review.lines(decided.plan)).toEqual([
			"functional+quality at tier balanced: one code path",
			"docs: README changed",
			"skipped compat: no persisted data in the diff",
		]);
	});

	// The shape claude (haiku) answered in a live run: a null tier for the run's model.
	it("takes a null tier or reason as none given", () => {
		const decided = decide(
			answered({
				groups: [
					{
						lenses: ["functional", "quality", "docs"],
						tier: null,
						reason: "small but risky",
					},
				],
				skipped: [{ lens: "compat", reason: null }],
			}),
		);
		expect(decided.plan).toEqual({
			groups: [
				{
					lenses: ["functional", "quality", "docs"],
					reason: "small but risky",
				},
			],
			skipped: [{ lens: "compat", reason: "no reason given" }],
		});
	});

	it("reads the last fenced block that is a plan, after any thinking aloud", () => {
		const summary = [
			"First thought:\n```json\n{ not json\n```",
			answered({
				groups: [
					{
						lenses: ["functional", "quality", "docs", "compat"],
						reason: "small",
					},
				],
			}),
		].join("\n\n");
		expect(decide(summary).plan.groups).toEqual([
			{ lenses: ["functional", "quality", "docs", "compat"], reason: "small" },
		]);
	});

	it("falls back to every lens on its own when the answer holds no plan, saying why", () => {
		for (const summary of [
			"I looked and it is fine.",
			"```json\n{ broken\n```",
			answered({ groups: "all" }),
			"",
		]) {
			const { plan } = decide(summary);
			expect(plan.fallback).toBe("triage answered no review plan");
			expect(plan.groups.map((g) => g.lenses)).toEqual([
				["functional"],
				["quality"],
				["docs"],
				["compat"],
			]);
			expect(plan.skipped).toEqual([]);
		}
	});

	it("falls back when the session did not finish, with its outcome as the reason", () => {
		const { plan } = Review.decide(
			{ outcome: "error", detail: "the recheck changed the working tree" },
			LENSES,
			TIERS,
		);
		expect(plan.fallback).toBe(
			"triage error: the recheck changed the working tree",
		);
		expect(plan.groups).toHaveLength(4);
	});

	it("honors an explicit skip of an always lens and keeps each lens in its first place", () => {
		const decided = decide(
			answered({
				groups: [{ lenses: ["quality", "quality"], reason: "code" }],
				skipped: [
					{ lens: "functional", reason: "triage chose to skip" },
					{ lens: "quality", reason: "duplicate" },
					{ lens: "docs", reason: "no docs" },
					{ lens: "compat", reason: "no data" },
				],
			}),
		);
		expect(decided.plan.groups).toEqual([
			{ lenses: ["quality"], reason: "code" },
		]);
		expect(decided.plan.skipped).toEqual([
			{ lens: "functional", reason: "triage chose to skip" },
			{ lens: "docs", reason: "no docs" },
			{ lens: "compat", reason: "no data" },
		]);
		expect(decided.notes).toEqual([]);
	});

	it("drops a lens the run does not have, and records omitted lenses as skipped", () => {
		const decided = decide(
			answered({
				groups: [{ lenses: ["functional", "perf"], reason: "code" }],
				skipped: [{ lens: "docs", reason: "no docs" }],
			}),
		);
		expect(decided.plan.groups).toEqual([
			{ lenses: ["functional"], reason: "code" },
		]);
		expect(decided.plan.skipped).toEqual([
			{ lens: "docs", reason: "no docs" },
			{ lens: "quality", reason: "the triage's plan did not place it" },
			{ lens: "compat", reason: "the triage's plan did not place it" },
		]);
		expect(Review.lines(decided.plan)).toContain(
			"skipped quality: the triage's plan did not place it",
		);
		expect(decided.notes).toEqual([
			"triage named perf, which is not a lens of this run: dropped",
		]);
	});

	it("drops a tier no run knows, so the group runs on the run's model", () => {
		const decided = decide(
			answered({
				groups: [
					{
						lenses: ["functional", "quality", "docs", "compat"],
						tier: "huge",
						reason: "all",
					},
				],
			}),
		);
		expect(decided.plan.groups).toEqual([
			{ lenses: ["functional", "quality", "docs", "compat"], reason: "all" },
		]);
		expect(decided.notes[0]).toContain("tier huge, which is not a tier");
	});
});

describe("Review.diff", () => {
	it("counts files and changed lines from numstat, a binary file and each untracked one as a file", () => {
		expect(
			Review.diff(
				"abc",
				" a | 3 ++-",
				"2\t1\ta.ts\n-\t-\tlogo.png\n10\t0\tb.md\n",
				["a.ts", "logo.png", "b.md"],
				["new.ts"],
			),
		).toEqual({
			base: "abc",
			stat: " a | 3 ++-",
			untracked: ["new.ts"],
			paths: ["a.ts", "logo.png", "b.md", "new.ts"],
			files: 4,
			lines: 13,
		});
	});
});

describe("Review.size", () => {
	const CALM: Review.Signals = { reclaimed: [], continued: false, red: false };
	const sized = (lines: number, files: number, paths: string[] = []) =>
		Review.size({ lines, files, paths }, CALM).size;

	it("sizes by changed lines: small under 150, medium under 400, large from 400", () => {
		expect([sized(0, 1), sized(149, 1), sized(150, 1)]).toEqual([
			"small",
			"small",
			"medium",
		]);
		expect([sized(399, 1), sized(400, 1), sized(5000, 1)]).toEqual([
			"medium",
			"large",
			"large",
		]);
	});

	it("keeps a change over 15 files from small, and no file count alone makes one large", () => {
		expect([sized(10, 15), sized(10, 16), sized(10, 500)]).toEqual([
			"small",
			"medium",
			"medium",
		]);
	});

	it("says what decided it", () => {
		expect(
			Review.sizeLine(Review.size({ lines: 36, files: 1, paths: [] }, CALM)),
		).toBe("review sized small: 36 lines in 1 file");
	});

	it("raises the size one step on a sign the work was hard, and never past large", () => {
		const diff = { lines: 36, files: 1, paths: [] };
		expect(
			Review.size(diff, { reclaimed: ["K-2"], continued: true, red: true }),
		).toEqual({
			size: "medium",
			reasons: [
				"36 lines in 1 file",
				"raised from small: K-2 claimed again, a session was nudged to continue, a gate went red",
			],
		});
		expect(
			Review.size({ ...diff, lines: 200 }, { ...CALM, red: true }).size,
		).toBe("large");
		expect(
			Review.size({ ...diff, lines: 900 }, { ...CALM, red: true }),
		).toEqual({
			size: "large",
			reasons: ["900 lines in 1 file"],
		});
	});

	it("sizes a change touching a risky glob large, whatever its lines", () => {
		const diff = {
			lines: 3,
			files: 2,
			paths: ["README.md", "packages/core/sync/resolve.ts"],
		};
		expect(Review.size(diff, CALM, ["packages/core/sync/**"])).toEqual({
			size: "large",
			reasons: [
				"3 lines in 2 files",
				"packages/core/sync/resolve.ts matches packages/core/sync/** (loop.review.risky)",
			],
		});
		expect(Review.size(diff, CALM, ["migrations/**"]).size).toBe("small");
	});
});

describe("Review.offered", () => {
	const size = (s: Review.Size): Review.Sized => ({ size: s, reasons: ["x"] });
	it("withholds frontier from a medium change only", () => {
		expect(Review.offered(TIERS, size("medium"))).toEqual(["balanced", "fast"]);
		expect(Review.offered(TIERS, size("large"))).toEqual(TIERS);
		expect(Review.offered(TIERS, undefined)).toEqual(TIERS);
	});
});

let home = "";
let first = "";
beforeEach(async () => {
	home = mkdtempSync(join(tmpdir(), "loop-review-"));
	await Planner.init(home);
	writeFileSync(join(home, "code.txt"), "before\n");
	// The tracker, the agent and its notes live here too: only code.txt is the run's change.
	writeFileSync(join(home, ".gitignore"), "*\n!code.txt\n!.gitignore\n");
	GitFixture.run(home, ["init", "-q"]);
	GitFixture.run(home, ["add", "code.txt", ".gitignore"]);
	GitFixture.run(home, ["commit", "-q", "-m", "first"]);
	first = GitFixture.run(home, ["rev-parse", "HEAD"]).trim();
	writeFileSync(join(home, "code.txt"), "after\n");
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

// Answers a triage prompt with the plan in `plan.json`, then ends every turn; each prompt is kept.
// With `triage.edits` present, the triage also edits code.txt.
const AGENT = `
import { createInterface } from "node:readline";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
const send = (message) => console.log(JSON.stringify({ jsonrpc: "2.0", ...message }));
createInterface({ input: process.stdin }).on("line", line => {
 const message = JSON.parse(line);
 if (message.method === "initialize") send({ id: message.id, result: { protocolVersion: message.params.protocolVersion, agentCapabilities: {} } });
 if (message.method === "session/new") send({ id: message.id, result: { sessionId: "fixture" } });
 if (message.method === "session/prompt") {
  const text = message.params.prompt.filter(p => p.type === "text").map(p => p.text).join("\\n");
  appendFileSync("prompts.jsonl", JSON.stringify(text) + "\\n");
  if (text.startsWith(${JSON.stringify(Review.OPENING)})) {
   if (existsSync("triage.edits")) appendFileSync("code.txt", "edited by the triage\\n");
   const plan = readFileSync("plan.json", "utf8");
   send({ method: "session/update", params: { sessionId: "fixture", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "\`\`\`json\\n" + plan + "\\n\`\`\`" } } } });
  }
  send({ id: message.id, result: { stopReason: "end_turn" } });
 }
});
`;

const add = async (
	title: string,
	extra: Record<string, unknown> = {},
): Promise<Task> => {
	const created = await Planner.addTask(home, {
		title,
		kind: "issue",
		state: "next",
		...extra,
	});
	if (!created.ok) throw created.error;
	return created.value;
};

const start = async (
	input: LoopConfig.Input,
	extra: Partial<RunStore.Run> = {},
	plan: unknown = {
		groups: [
			{
				lenses: ["functional", "quality"],
				tier: "balanced",
				reason: "one code path",
			},
		],
	},
): Promise<RunStore.Run> => {
	const parent = await add("parent");
	await add("child", { parentTaskId: parent.id, state: "done" });
	const config = LoopConfig.Schema.safeParse({
		implementer: "gemini",
		gates: { ok: "true" },
		lenses: ["functional", "quality"],
		budget: { continuations: 0 },
		...input,
	});
	if (!config.success) throw config.error;
	const created = RunStore.create(home, {
		version: 1,
		id: "run-1",
		parentId: parent.id,
		parentShortId: parent.shortId ?? parent.id,
		projectDir: home,
		base: { sha: first },
		config: config.data,
		status: "pending",
		createdAt: new Date().toISOString(),
		claims: [],
		usage: {},
		continuationsUsed: 0,
		inboxRead: 0,
		steering: Steering.INITIAL,
		gateRuns: [],
		...extra,
	});
	if (!created.ok) throw created.error;
	writeFileSync(join(home, "plan.json"), JSON.stringify(plan));
	const agent = join(home, "agent.mjs");
	writeFileSync(agent, AGENT);
	const ended = await Runner.run("run-1", {
		home,
		basePath: home,
		host: testHost(home),
		kabaneBin: () => "/nonexistent/kabane",
		pid: process.pid,
		overrides: TestHarnesses.overrides({
			gemini: { command: process.execPath, args: [agent] },
		}),
		// The tree is code.txt: what a session edits there changes it.
		tree: async () => readFileSync(join(home, "code.txt"), "utf8"),
		tickMs: 5,
	});
	if (!ended.ok) throw ended.error;
	return ended.value;
};

const prompts = (): string[] => {
	const file = join(home, "prompts.jsonl");
	return existsSync(file)
		? readFileSync(file, "utf8")
				.trim()
				.split("\n")
				.map((line) => String(JSON.parse(line)))
		: [];
};

const trace = (type: string): string[] => {
	const events = RunStore.readEvents(home, "run-1");
	return events.ok
		? events.value.filter((e) => e.type === type).map((e) => e.summary)
		: [];
};

// A one-line change sizes small and skips triage; a risky path keeps these runs triaging.
const RISKY: LoopConfig.Input = { review: { risky: ["code.txt"] } };

describe("Runner review triage", () => {
	it("keeps the answered group for a large diff after triaging once at loop.review.tier", async () => {
		for (let i = 0; i < 25; i++) {
			const name = `large-${i}.txt`;
			writeFileSync(join(home, name), "changed\n".repeat(40));
			GitFixture.run(home, ["add", "-f", name]);
		}
		const run = await start({ review: { tier: "triage" } });

		expect([run.status, run.exit?.reason]).toEqual(["completed", "plan-done"]);
		expect(
			run.claims.map((c) => [c.lane, c.triage, c.lenses, c.outcome]),
		).toEqual([
			["triage", true, undefined, "done"],
			["functional+quality-lens", undefined, ["functional", "quality"], "done"],
		]);
		expect(run.review).toEqual({
			groups: [
				{
					lenses: ["functional", "quality"],
					tier: "balanced",
					reason: "one code path",
				},
			],
			skipped: [],
		});
		expect(run.reviewSize).toEqual({
			size: "large",
			reasons: ["1002 lines in 26 files"],
		});
		expect(trace("review")).toEqual([
			"review sized large: 1002 lines in 26 files",
			"functional+quality at tier balanced: one code path",
		]);
		const claims = trace("claim");
		expect(claims[0]).toStartWith(
			"gemini at tier triage triages the review of",
		);
		expect(claims[0]).toContain("26 files and 1002 lines changed");
		expect(claims[1]).toContain("gemini at tier balanced reviews");
		expect(prompts()[1]).not.toContain("stands down");
		// The brief: the diff stat from the base, and each lens with its frontmatter.
		const [triage] = prompts();
		expect(triage).toStartWith(Review.OPENING);
		expect(triage).toContain(`git diff --stat ${first}`);
		expect(triage).toContain("code.txt");
		expect(triage).toContain("- `functional` (always runs: never skip it)");
		// Where it works, read-only, as a lens's brief says it (`Brief.working`).
		expect(triage).toContain("Review here without changing files.");
		const events = RunStore.readEvents(home, "run-1");
		const types = events.ok ? events.value.map((e) => e.type) : [];
		expect(types.indexOf("gate_passed")).toBeLessThan(types.indexOf("claim"));
	});

	it("reviews a small change with no triage: every lens in one session on the run's model", async () => {
		const run = await start({});
		expect([run.status, run.exit?.reason]).toEqual(["completed", "plan-done"]);
		expect(run.claims.map((c) => [c.lane, c.tier])).toEqual([
			["functional+quality-lens", undefined],
		]);
		expect(run.reviewSize).toEqual({
			size: "small",
			reasons: ["2 lines in 1 file"],
		});
		expect(trace("review")).toEqual([
			"review sized small: 2 lines in 1 file",
			"functional+quality: a small change: every lens reviews in one session on the run's model",
		]);
		expect(prompts().some((p) => p.startsWith(Review.OPENING))).toBe(false);
		// With no triage, the session itself may stand a lens down, by its frontmatter.
		const [review] = prompts();
		expect(review).toContain(
			"A lens whose line names nothing the diff touches stands down",
		);
		expect(review).toContain(
			"# Lens `functional`\n\nIt always reviews: never stand it down.",
		);
		expect(review).toContain(
			"# Lens `quality`\n\nIt reviews: a change to code, meaning source",
		);
	});

	it("triages a medium change without offering it frontier", async () => {
		writeFileSync(join(home, "code.txt"), "after\n".repeat(200));
		const run = await start(
			{},
			{},
			{
				groups: [
					{
						lenses: ["functional", "quality"],
						tier: "frontier",
						reason: "risky",
					},
				],
			},
		);
		expect(run.reviewSize?.size).toBe("medium");
		const [triage] = prompts();
		expect(triage).toContain("Give each group a tier (balanced, fast)");
		// The tier it was not offered is dropped, as any unknown tier is.
		expect(run.review?.groups).toEqual([
			{ lenses: ["functional", "quality"], reason: "risky" },
		]);
		expect(trace("warning")).toContain(
			"triage asked for tier frontier, which is withheld from a medium change: functional+quality runs on the run's model",
		);
	});

	// git quotes and escapes a non-ASCII path in its line output; a quoted one would match no glob.
	it("sizes a change to a risky non-ASCII path large, tracked or new to git", async () => {
		mkdirSync(join(home, "migrations"));
		writeFileSync(join(home, "migrations", "é.sql"), "select 1;\n");
		GitFixture.run(home, ["add", "-f", "migrations/é.sql"]);
		const run = await start({ review: { risky: ["migrations/**"] } });
		expect(run.reviewSize?.reasons).toEqual([
			"3 lines in 2 files",
			"migrations/é.sql matches migrations/** (loop.review.risky)",
		]);
	});

	it("sizes an untracked risky non-ASCII path large", async () => {
		mkdirSync(join(home, "migrations"));
		writeFileSync(join(home, "migrations", "ü.sql"), "select 1;\n");
		writeFileSync(
			join(home, ".gitignore"),
			"*\n!code.txt\n!.gitignore\n!migrations/\n!migrations/*\n",
		);
		const run = await start({ review: { risky: ["migrations/**"] } });
		expect(run.reviewSize?.size).toBe("large");
		expect(run.reviewSize?.reasons.at(-1)).toBe(
			"migrations/ü.sql matches migrations/** (loop.review.risky)",
		);
	});

	const redPass = (exit: number | null) => ({
		at: "2026-11-14T00:00:00.000Z",
		taskId: "K-2",
		results: [
			{ name: "ok", command: "false", ok: false, exit, ms: 1, tail: "" },
		],
		ok: false,
		tree: "red",
	});

	it("triages a small change whose gates went red during the run, sized medium", async () => {
		const run = await start({}, { gateRuns: [redPass(1)] });
		expect(run.reviewSize).toEqual({
			size: "medium",
			reasons: ["2 lines in 1 file", "raised from small: a gate went red"],
		});
		expect(run.claims[0]?.lane).toBe("triage");
	});

	it("does not count a gate a stop killed as red: it says nothing about the work", async () => {
		const run = await start({}, { gateRuns: [redPass(null)] });
		expect(run.reviewSize?.size).toBe("small");
	});

	it("counts a skipped lens as reviewed: it gets no session", async () => {
		const run = await start(
			RISKY,
			{},
			{
				groups: [{ lenses: ["functional"], reason: "code" }],
				skipped: [{ lens: "quality", reason: "nothing to read" }],
			},
		);
		expect([run.status, run.exit?.reason]).toEqual(["completed", "plan-done"]);
		expect(run.claims.map((c) => c.lane)).toEqual([
			"triage",
			"functional-lens",
		]);
		expect(trace("review")).toEqual([
			"review sized large: 2 lines in 1 file; code.txt matches code.txt (loop.review.risky)",
			"functional: code",
			"skipped quality: nothing to read",
		]);
	});

	it("does not triage again with a plan stored", async () => {
		const run = await start(
			{},
			{
				review: {
					groups: [
						{ lenses: ["functional"], reason: "stored" },
						{ lenses: ["quality"], reason: "stored" },
					],
					skipped: [],
				},
			},
		);
		expect([run.status, run.exit?.reason]).toEqual(["completed", "plan-done"]);
		expect(run.claims.map((c) => c.lane)).toEqual([
			"functional-lens",
			"quality-lens",
		]);
		expect(prompts().some((p) => p.startsWith(Review.OPENING))).toBe(false);
	});

	it("with mode all, runs every lens in a session of its own and records no plan", async () => {
		const run = await start({ review: { mode: "all" } });
		expect(run.claims.map((c) => c.lane)).toEqual([
			"functional-lens",
			"quality-lens",
		]);
		expect(run.review).toBeUndefined();
		expect(trace("review")).toEqual([]);
	});

	it("with one lens, does not triage", async () => {
		const run = await start({ lenses: ["functional"] });
		expect(run.claims.map((c) => c.lane)).toEqual(["functional-lens"]);
		expect(run.review).toBeUndefined();
	});

	it("never triages a review already under way: the lenses left run one each", async () => {
		const run = await start(
			{},
			{
				claims: [
					{
						taskId: "parent",
						shortId: "K-1",
						harness: "gemini",
						lane: "functional-lens",
						sessionId: "s-functional",
						startedAt: "2026-11-14T00:00:00.000Z",
						endedAt: "2026-11-14T00:01:00.000Z",
						outcome: "done",
						continuations: 0,
						lenses: ["functional"],
					},
				],
			},
		);
		expect([run.status, run.exit?.reason]).toEqual(["completed", "plan-done"]);
		expect(run.claims.map((c) => c.lane)).toEqual([
			"functional-lens",
			"quality-lens",
		]);
		expect(run.review?.fallback).toBe("review already under way");
		expect(prompts().some((p) => p.startsWith(Review.OPENING))).toBe(false);
	});

	it("runs an interrupted triage again, in a new session", async () => {
		const run = await start(RISKY, {
			status: "failed",
			exit: { reason: "runner-died" },
			claims: [
				{
					taskId: "parent",
					shortId: "K-1",
					harness: "gemini",
					lane: "triage",
					sessionId: "s-triage",
					startedAt: "2026-11-14T00:00:00.000Z",
					continuations: 0,
					triage: true,
				},
			],
		});
		expect(run.claims.map((c) => [c.lane, c.outcome])).toEqual([
			["triage", "interrupted"],
			["triage#2", "done"],
			["functional+quality-lens", "done"],
		]);
		expect(run.review?.fallback).toBeUndefined();
	});

	it("with no base to diff against, starts no triage and runs every lens on its own", async () => {
		const run = await start({}, { base: undefined });
		expect(run.claims.map((c) => c.lane)).toEqual([
			"functional-lens",
			"quality-lens",
		]);
		expect(run.review?.fallback).toBe("no base to diff against");
		expect(trace("review")).toEqual([
			"functional: no base to diff against",
			"quality: no base to diff against",
		]);
	});

	// Git reads failing are not an empty diff: a plan made on one would skip lenses on nothing.
	it("with a diff git cannot read, starts no triage and runs every lens on its own, naming the read", async () => {
		const missing = "0123456789abcdef0123456789abcdef01234567";
		const run = await start({}, { base: { sha: missing } });
		expect([run.status, run.exit?.reason]).toEqual(["completed", "plan-done"]);
		expect(run.claims.map((c) => c.lane)).toEqual([
			"functional-lens",
			"quality-lens",
		]);
		expect(run.review?.fallback).toStartWith(
			`triage did not start: \`git diff --stat --no-color ${missing}\` failed`,
		);
		expect(prompts().some((p) => p.startsWith(Review.OPENING))).toBe(false);
	});

	it("falls back when the triage answers no plan, and the run goes on", async () => {
		const run = await start(RISKY, {}, "not a plan");
		expect([run.status, run.exit?.reason]).toEqual(["completed", "plan-done"]);
		expect(run.claims.map((c) => c.lane)).toEqual([
			"triage",
			"functional-lens",
			"quality-lens",
		]);
		expect(run.review?.fallback).toBe("triage answered no review plan");
	});

	it("falls back when the triage edits the tree, naming the triage, and leaves its edits in place", async () => {
		writeFileSync(join(home, "triage.edits"), "");
		const run = await start(RISKY);
		expect([run.status, run.exit?.reason]).toEqual(["completed", "plan-done"]);
		expect(run.claims.map((c) => [c.lane, c.outcome])).toEqual([
			["triage", "error"],
			["functional-lens", "done"],
			["quality-lens", "done"],
		]);
		const edited =
			"the triage changed the working tree, which a triage must not do: its changes are left in place and every lens reviews in a session of its own";
		expect(run.review?.fallback).toBe(`triage error: ${edited}`);
		expect(trace("session_end")[0]).toBe(`error: ${edited}`);
		expect(readFileSync(join(home, "code.txt"), "utf8")).toBe(
			"after\nedited by the triage\n",
		);
	});
});
