import { afterEach, beforeEach, describe, expect, it } from "bun:test";
// `kabane loop` as the CLI calls it: argv parsed by the shared parser, run against a real tracker.
import "@kabane/core/testing";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ok, Planner } from "@kabane/core";
import { parseArgs, Settings } from "@kabane/extension";
import { Loop } from "./commands";
import { LoopConfig } from "./config";
import { Elicitation } from "./elicitation";
import { loop, start } from "./extension";
import { Steering } from "./steering";
import { RunStore } from "./store";
import { TestHarnesses } from "./test-harnesses";
import { testHost } from "./test-host";
import { TestSessions } from "./test-sessions";

let home = "";

beforeEach(async () => {
	home = mkdtempSync(join(tmpdir(), "loop-extension-"));
	await Planner.init(home);
});

afterEach(() => rmSync(home, { recursive: true, force: true }));

const kabaneLoop = (...argv: string[]) => {
	const command = loop(testHost(home)).commands?.find((c) => c.name === "loop");
	if (!command) throw new Error("no loop command");
	return command.run(parseArgs(argv), {
		home,
		store: home,
		cwd: home,
		actor: "kabane://actor/human/test",
		harnessMode: "auto",
		device: "test",
		settings: Settings.port(async () => ok([])),
	});
};

// The runner `start` spawns: the real `Loop.run` on this test's tracker, as `kabane loop run` runs
// it, with no harness a lens session could reach.
const RUNNER = [
	`import ${JSON.stringify(Bun.resolveSync("@kabane/core/testing", import.meta.dir))};`,
	`import { Loop } from ${JSON.stringify(join(import.meta.dir, "commands.ts"))};`,
	`import { testHost } from ${JSON.stringify(join(import.meta.dir, "test-host.ts"))};`,
	`const home = process.env.KABANE_HOME ?? "";`,
	`const ran = await Loop.run({ home, basePath: home, host: testHost(home), kabaneBin: () => "/nonexistent/kabane", overrides: ${JSON.stringify(TestHarnesses.NOWHERE)} }, process.argv[1] ?? "");`,
	`process.exit(ran.ok ? 0 : 1);`,
].join("\n");

describe("kabane loop start", () => {
	it("says where to move a lens read from the old directory, and nothing once the skill has it", async () => {
		const repo = join(home, "repo");
		const legacy = join(repo, ".kabane/loop/lenses/security.md");
		const skill = join(
			repo,
			".agents/skills/dispatch/references/lenses/security.md",
		);
		const created = await Planner.addTask(home, {
			title: "lone",
			kind: "issue",
			state: "done",
		});
		if (!created.ok) throw created.error;
		const id = created.value.id;
		const deps = {
			home,
			basePath: home,
			host: testHost(home),
			kabaneBin: () => "/nonexistent/kabane",
			cwd: home,
			actor: "kabane://actor/human/test",
			mode: "auto" as const,
			settings: Settings.port(async () => ok([])),
			runner: (runId: string) => [process.execPath, "-e", RUNNER, runId],
		};
		const argv = [
			"start",
			id,
			"--dir",
			repo,
			"--no-worktree",
			"--lens",
			"security",
		];
		const startOnce = async () => {
			const started = await start(parseArgs(argv), deps, id);
			const runId = RunStore.RunSchema.parse(started.json).id;
			const stopped = await Loop.stop({ home, waitMs: 15_000 }, runId);
			expect(stopped.ok && RunStore.isLive(stopped.value.status)).toBe(false);
			return started;
		};
		mkdirSync(join(repo, ".kabane/loop/lenses"), { recursive: true });
		writeFileSync(legacy, "# Security\n");
		const moved = await startOnce();
		expect(moved.exitCode).toBe(0);
		expect(moved.text).toContain(
			`  note: lens security is read from ${legacy}; move it to ${skill}`,
		);
		mkdirSync(join(repo, ".agents/skills/dispatch/references/lenses"), {
			recursive: true,
		});
		writeFileSync(skill, "# Security\n");
		const overridden = await startOnce();
		expect(overridden.exitCode).toBe(0);
		expect(overridden.text).not.toContain("note: lens");
	}, 30_000);

	it("refuses a flag it does not take, rather than starting without it", async () => {
		const refused = await kabaneLoop(
			"start",
			"K-1",
			"--work-tree",
			"--gates",
			"test=bun test",
		);
		expect(refused.exitCode).toBe(2);
		expect(refused.text).toStartWith(
			"Error: Unknown loop start flags: --work-tree, --gates\n",
		);
	});

	it("refuses the removed wall-time flag", async () => {
		const refused = await kabaneLoop("start", "K-1", "--wall-minutes", "120");
		expect(refused.exitCode).toBe(2);
		expect(refused.text).toStartWith(
			"Error: Unknown loop start flag: --wall-minutes\n",
		);
	});

	it("refuses --no-worktree with a value, which would otherwise start a worktree run", async () => {
		const refused = await kabaneLoop("start", "K-1", "--no-worktree", "yes");
		expect(refused.exitCode).toBe(2);
		expect(refused.text).toStartWith(
			'Error: --no-worktree takes no value, not "yes"\n',
		);
	});

	it("refuses a switch and its --no- form together", async () => {
		const refused = await kabaneLoop(
			"start",
			"K-1",
			"--worktree",
			"--no-worktree",
		);
		expect(refused.exitCode).toBe(2);
		expect(refused.text).toContain("Give one of --worktree and --no-worktree");
		const recheck = await kabaneLoop(
			"start",
			"K-1",
			"--recheck",
			"--no-recheck",
		);
		expect(recheck.exitCode).toBe(2);
		expect(recheck.text).toContain("Give one of --recheck and --no-recheck");
	});

	it("refuses a --land mode it does not have", async () => {
		const refused = await kabaneLoop("start", "K-1", "--land", "squash");
		expect(refused.exitCode).toBe(2);
		expect(refused.text).toStartWith(
			"Error: --land must be one of none, pr, merge\n",
		);
	});

	it("refuses an --isolation it does not have", async () => {
		const refused = await kabaneLoop("start", "K-1", "--isolation", "none");
		expect(refused.exitCode).toBe(2);
		expect(refused.text).toStartWith(
			"Error: --isolation must be one of worktree, shared\n",
		);
	});

	it("takes its own flags and the ones every command takes", async () => {
		const started = await kabaneLoop(
			"start",
			"K-404",
			"--worktree",
			"--no-recheck",
			"--isolation",
			"shared",
			"--land",
			"pr",
			"--as",
			"kabane://actor/human/test",
		);
		// Past the flags: the parent is what is missing.
		expect(started.exitCode).toBe(1);
		expect(started.text).not.toContain("Unknown loop start flag");
	});
});

describe("kabane loop land", () => {
	it("takes a --land that lands something, and refuses none", async () => {
		const refused = await kabaneLoop("land", "run-1", "--land", "none");
		expect(refused.exitCode).toBe(2);
		expect(refused.text).toStartWith(
			"Error: --land must be one of pr, merge\n",
		);
		// Past the flag: the run is what is missing.
		const missing = await kabaneLoop("land", "run-404", "--land", "merge");
		expect(missing.exitCode).toBe(1);
		expect(missing.text).not.toContain("--land must be");
	});
});

describe("kabane loop status, after a landing", () => {
	it("says why a branch did not land, and the command that tries again", async () => {
		const config = LoopConfig.Schema.safeParse({ land: "pr" });
		if (!config.success) throw config.error;
		const created = RunStore.create(home, {
			version: 1,
			id: "run-1",
			parentId: "01PARENT",
			parentShortId: "K-1",
			projectDir: home,
			config: config.data,
			status: "completed",
			createdAt: new Date().toISOString(),
			claims: [],
			usage: {},
			continuationsUsed: 0,
			inboxRead: 0,
			steering: Steering.INITIAL,
			gateRuns: [],
			landing: {
				at: new Date().toISOString(),
				ok: false,
				summary: "Not landed: git push failed.",
			},
		});
		if (!created.ok) throw created.error;

		const shown = await kabaneLoop("status", "run-1");

		expect(shown.text).toContain(
			"\n  Not landed: git push failed.\n  land again: kabane loop land run-1",
		);
	});
});

describe("kabane loop status, its claims", () => {
	it("says how the review was sized, what ran each claim, with where its model came from, and why an errored one ended", async () => {
		const config = LoopConfig.Schema.safeParse({});
		if (!config.success) throw config.error;
		const at = new Date().toISOString();
		const claim = (lane: string, extra: Partial<RunStore.Claim>) => ({
			taskId: lane,
			shortId: lane,
			harness: "claude",
			lane,
			sessionId: `s-${lane}`,
			startedAt: at,
			continuations: 0,
			...extra,
		});
		const created = RunStore.create(home, {
			version: 1,
			id: "run-1",
			parentId: "01PARENT",
			parentShortId: "K-1",
			projectDir: home,
			config: config.data,
			status: "completed",
			createdAt: at,
			claims: [
				claim("K-2", {
					model: "haiku",
					modelSource: "tier",
					tier: "fast",
					endedAt: at,
					outcome: "done",
				}),
				claim("K-3", {
					agent: "board-ui",
					model: "opus",
					modelSource: "agent",
				}),
				claim("K-4", {
					harness: "codex",
					model: "gpt-6-astra",
					modelSource: "default",
				}),
				claim("K-5", { model: "sonnet", modelSource: "run" }),
				claim("K-6", {
					endedAt: at,
					outcome: "error",
					detail: "ACP connection closed\nstderr: spawn failed",
				}),
				claim("K-7", { endedAt: at, outcome: "error" }),
				claim("K-8", { endedAt: at, outcome: "done", detail: "K-8 is done" }),
			],
			usage: {},
			continuationsUsed: 0,
			inboxRead: 0,
			steering: Steering.INITIAL,
			gateRuns: [],
			reviewSize: { size: "small", reasons: ["36 lines in 1 file"] },
		});
		if (!created.ok) throw created.error;

		const shown = await kabaneLoop("status", "run-1");
		expect(shown.text?.split("\n")).toContain(
			"  review sized small: 36 lines in 1 file",
		);

		// Whole lines: a substring would let an unwanted suffix such as `done: K-8 is done` through.
		const claimLines = (shown.text ?? "")
			.split("\n")
			.filter((l) => l.startsWith("  K-"));
		expect(claimLines).toEqual([
			"  K-2  claude  model haiku (tier fast)  done",
			"  K-3  claude  agent board-ui  model opus (board-ui's pin)  running",
			"  K-4  codex  model gpt-6-astra (the harness's default)  running",
			"  K-5  claude  model sonnet (the run's model)  running",
			"  K-6  claude  error: ACP connection closed",
			"  K-7  claude  error",
			"  K-8  claude  done",
		]);
	});
});

describe("kabane loop status, after a landing its runner died in", () => {
	it("says the landing is not undone, what to put back, and the command that goes on", async () => {
		const config = LoopConfig.Schema.safeParse({ land: "pr" });
		if (!config.success) throw config.error;
		const created = RunStore.create(home, {
			version: 1,
			id: "run-1",
			parentId: "01PARENT",
			parentShortId: "K-1",
			projectDir: home,
			worktree: "/tmp/run-1/worktree",
			branch: "k-1-fix",
			config: config.data,
			status: "failed",
			exit: { reason: RunStore.LANDING_UNRECOVERED },
			landingFrom: "0123456789abcdef0123",
			createdAt: new Date().toISOString(),
			claims: [],
			usage: {},
			continuationsUsed: 0,
			inboxRead: 0,
			steering: Steering.INITIAL,
			gateRuns: [],
		});
		if (!created.ok) throw created.error;

		const shown = await kabaneLoop("status", "run-1");

		expect(shown.text).toContain(
			"  interrupted landing not undone: put branch k-1-fix in /tmp/run-1/worktree back at 0123456789ab (remove a lock file git left there if it says so), then kabane loop resume run-1",
		);
	});
});

describe("kabane loop prune", () => {
	it("says so when no run has a worktree left to remove", async () => {
		const pruned = await kabaneLoop("prune");
		expect(pruned.exitCode).toBe(0);
		expect(pruned.text).toBe("No run worktrees left");
	});
});

describe("kabane loop status", () => {
	it("lines a form question's later lines up under its first, with its choices", async () => {
		const issue = await Planner.addTask(home, {
			kind: "issue",
			state: "next",
			title: "lone",
		});
		if (!issue.ok) throw issue.error;
		const config = LoopConfig.Schema.safeParse({});
		if (!config.success) throw config.error;
		const created = RunStore.create(home, {
			version: 1,
			id: "run-1",
			parentId: issue.value.id,
			parentShortId: issue.value.shortId ?? issue.value.id,
			projectDir: home,
			config: config.data,
			status: "running",
			pid: process.pid,
			createdAt: new Date().toISOString(),
			claims: [],
			usage: {},
			continuationsUsed: 0,
			inboxRead: 0,
			steering: Steering.INITIAL,
			gateRuns: [],
		});
		if (!created.ok) throw created.error;
		const session = await TestSessions.open(home, {
			taskId: issue.value.id,
			agent: "claude",
			externalRef: "loop:run-1",
		});
		if (!session.ok) throw session.error;
		const request = {
			message: "Which store should the cache use?",
			fields: [
				{
					key: "question_0",
					title: "Store",
					required: false,
					type: "choice" as const,
					options: [{ value: "Redis", label: "Redis" }],
				},
			],
		};
		const [store] = Elicitation.questions(request.fields);
		if (!store) throw new Error("no question");
		const asked = await TestSessions.append(home, {
			sessionId: session.value.id,
			type: "question",
			body: Elicitation.body("claude", request, store, { index: 0, total: 1 }),
		});
		if (!asked.ok) throw asked.error;

		const status = await kabaneLoop("status", "run-1");
		expect(status.text).toContain(
			[
				`  waiting on you: ${issue.value.shortId} claude asks: Which store should the cache use?`,
				"    Store",
				"    1. Redis",
				"    2. skip",
				"    3. decline",
				`    kabane loop answer ${asked.value.id} <option>`,
			].join("\n"),
		);
		const live = RunStore.readRaw(home, "run-1");
		if (!live.ok) throw live.error;
		expect(
			RunStore.write(home, { ...live.value, pid: Bun.spawnSync(["true"]).pid })
				.ok,
		).toBe(true);
		const dead = await kabaneLoop("status", "run-1");
		expect(dead.text).toContain("no longer open because its runner died:");
		expect(dead.text).toContain("(the restarted run asks again)");
		expect(dead.text).not.toContain("withdrawn, its runner died");
	});
});

describe("kabane loop advise", () => {
	it("prints the advised settings with their reasons, and what each subtask's tags run it on", async () => {
		writeFileSync(
			join(home, "package.json"),
			JSON.stringify({ scripts: { test: "bun test" } }),
		);
		writeFileSync(join(home, "bun.lock"), "");
		mkdirSync(join(home, ".claude/agents"), { recursive: true });
		writeFileSync(
			join(home, ".claude/agents/docs-writer.md"),
			"---\nname: docs-writer\nmodel: haiku\n---\nWrite docs.\n",
		);
		const add = async (title: string, extra: Record<string, unknown>) => {
			const created = await Planner.addTask(home, {
				title,
				kind: "issue",
				state: "next",
				...extra,
			});
			if (!created.ok) throw created.error;
			return created.value;
		};
		const parent = await add("parser", {});
		const header = await add("header", {
			parentTaskId: parent.id,
			tags: ["tier:fast"],
			description: "Change src/parser.ts to read the header.",
		});
		const body = await add("body", {
			parentTaskId: parent.id,
			tags: ["tier:codex/frontier", "agent:reviewer"],
			description: "Change src/parser.ts to read the body.",
		});
		const docs = await add("docs", {
			parentTaskId: parent.id,
			tags: ["agent:docs-writer", "tier:balanced", "area:docs"],
			description: "Write docs/parser.md.",
		});
		const command = loop(testHost(home)).commands?.find(
			(c) => c.name === "loop",
		);
		if (!command) throw new Error("no loop command");
		const advised = await command.run(
			parseArgs(["advise", parent.shortId ?? parent.id]),
			{
				home,
				store: home,
				cwd: home,
				actor: "kabane://actor/human/test",
				harnessMode: "auto",
				device: "test",
				settings: Settings.port(async () =>
					ok([
						{
							layer: "global",
							label: "test",
							value: {
								tiers: {
									claude: { fast: "claude-haiku-4-5" },
									codex: { frontier: "gpt-5.5" },
								},
								harnesses: {
									codex: { command: "/bin/echo", args: ["--local"] },
								},
							},
						},
					]),
				),
			},
		);
		expect(advised.exitCode).toBe(0);
		const lines = advised.text.split("\n");
		// The project is no git repository, so a run works in place: one shared tree.
		// Each harness a session would open on, the one loop.harnesses replaces and the one it does not.
		expect(lines[2]).toMatch(
			/^ {2}claude launches npx -y @agentclientprotocol\/claude-agent-acp@\S+ \(the pinned adapter\)$/,
		);
		expect([lines[1], ...lines.slice(3, 10)]).toEqual([
			"  implementer claude  model unset  tiers frontier, balanced, fast",
			"  codex launches /bin/echo --local (loop.harnesses.codex)",
			"advised:",
			`  budget.concurrency 1 (now 1, the default in a shared tree): src/parser.ts referenced by ${header.shortId}, ${body.shortId} — potential merge conflict if run in parallel`,
			'  gates test="bun run test" (now none): package.json scripts, using bun from the lockfile',
			"  setup bun install (now unset): install dependencies in each worktree using the project's lockfile",
			'  start with: --concurrency 1 --gate test="bun run test"',
			'  no start flag, a setting: loop.setup "bun install"',
		]);
		expect(lines.slice(10)).toEqual([
			"subtasks:",
			`  ${header.shortId}  header`,
			"    tier:fast  claude  model claude-haiku-4-5 (tier fast)",
			`  ${body.shortId}  body`,
			"    tier:codex/frontier agent:reviewer  codex  model gpt-5.5 (tier frontier)",
			"    note: codex has no way to select a named agent, so it runs without reviewer",
			`  ${docs.shortId}  docs`,
			"    agent:docs-writer tier:balanced  claude  agent docs-writer  model haiku (docs-writer's pin)",
			"    note: tier balanced not applied: agent docs-writer pins haiku",
		]);
	});

	it("refuses a flag start does not take", async () => {
		const refused = await kabaneLoop("advise", "K-1", "--work-tree");
		expect(refused.exitCode).toBe(2);
		expect(refused.text).toStartWith(
			"Error: Unknown loop start flag: --work-tree\n",
		);
	});

	describe("loop.harnesses", () => {
		// `advise` on a parent with one subtask, under these settings layers, lowest first.
		const adviseUnder = async (
			...layers: { layer: "global" | "local"; value: unknown }[]
		) => {
			const parent = await Planner.addTask(home, {
				title: "parent",
				kind: "issue",
				state: "next",
			});
			if (!parent.ok) throw parent.error;
			const child = await Planner.addTask(home, {
				title: "child",
				kind: "issue",
				state: "next",
				parentTaskId: parent.value.id,
			});
			if (!child.ok) throw child.error;
			const command = loop(testHost(home)).commands?.find(
				(c) => c.name === "loop",
			);
			if (!command) throw new Error("no loop command");
			return command.run(
				parseArgs(["advise", parent.value.shortId ?? parent.value.id]),
				{
					home,
					store: home,
					cwd: home,
					actor: "kabane://actor/human/test",
					harnessMode: "auto",
					device: "test",
					settings: Settings.port(async () =>
						ok(layers.map((l) => ({ ...l, label: l.layer }))),
					),
				},
			);
		};

		it("refuses args with no command once the layers merge, and takes a command from another layer", async () => {
			const args = {
				layer: "global" as const,
				value: { harnesses: { claude: { args: ["--verbose"] } } },
			};
			const refused = await adviseUnder(args);
			expect(refused.exitCode).not.toBe(0);
			expect(refused.text).toContain(
				"loop.harnesses.claude.args is set with no loop.harnesses.claude.command",
			);
			const taken = await adviseUnder(args, {
				layer: "local",
				value: { harnesses: { claude: { command: "/bin/echo" } } },
			});
			expect(taken.exitCode).toBe(0);
			expect(taken.text).toContain(
				"  claude launches /bin/echo --verbose (loop.harnesses.claude)",
			);
		});

		it("refuses a command that is not there or not executable, by path or on PATH", async () => {
			writeFileSync(join(home, "acp.txt"), "not a program\n");
			for (const [command, says] of [
				[
					"/nonexistent/acp",
					"/nonexistent/acp is not there (/nonexistent/acp; a leading ~ is not expanded)",
				],
				[
					"~/acp",
					`~/acp is not there (${join(home, "~/acp")}; a leading ~ is not expanded)`,
				],
				["no-such-acp-adapter", "no-such-acp-adapter is not on PATH"],
				["./acp.txt", `${join(home, "acp.txt")} is not executable`],
			] as const) {
				const refused = await adviseUnder({
					layer: "local",
					value: { harnesses: { claude: { command } } },
				});
				expect(refused.exitCode).not.toBe(0);
				expect(refused.text).toContain(
					`loop.harnesses.claude.command ${says}, so no claude session could start`,
				);
			}
		});

		it("leaves alone a broken entry for a harness the run does not use", async () => {
			const advised = await adviseUnder({
				layer: "global",
				value: { harnesses: { codex: { command: "/nonexistent/codex-acp" } } },
			});
			expect(advised.exitCode).toBe(0);
			expect(advised.text).not.toContain("codex");
		});

		it("stores a relative command in the run's config as the absolute path it checked", async () => {
			mkdirSync(join(home, "dist"));
			writeFileSync(join(home, "dist", "acp"), "#!/bin/sh\n", { mode: 0o755 });
			const absolute = join(home, "dist", "acp");
			const layer = {
				layer: "local" as const,
				value: { harnesses: { claude: { command: "./dist/acp" } } },
			};
			const advised = await adviseUnder(layer);
			expect(advised.text).toContain(
				`  claude launches ${absolute} (loop.harnesses.claude)`,
			);
			const parent = await Planner.addTask(home, {
				title: "started",
				kind: "issue",
				state: "next",
			});
			if (!parent.ok) throw parent.error;
			await Loop.start(
				{
					home,
					basePath: home,
					host: testHost(home),
					kabaneBin: () => "/nonexistent/kabane",
					cwd: home,
					settings: Settings.port(async () =>
						ok([{ ...layer, label: "local" }]),
					),
					runner: () => ["/nonexistent/runner"],
				},
				{ parent: parent.value.id },
			);
			const runs = RunStore.list(home);
			if (!runs.ok) throw runs.error;
			expect(runs.value.map((r) => r.config.harnesses)).toEqual([
				{ claude: { command: absolute } },
			]);
		});
	});
});
