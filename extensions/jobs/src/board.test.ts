// The board's ports over a real tracker and the extension's real run table: the card a run maps to
// in each state, stop, and the triggers and dispatch of `a`. The runtime is a
// script of what hc would answer, because a test never starts a terminal (AGENTS.md, "Verify");
// the real hc path is the sandbox check.
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	defineTool,
	err,
	ok,
	Oplog,
	Planner,
	type ProjectScope,
	type Result,
	registeredTools,
	ScopeUri,
	tryCatch,
	trySync,
	withDb,
} from "@kabane/core";
import { configureTestRuntime } from "@kabane/core/testing";
import {
	conciseSuccess,
	createHostRecord,
	createHostStore,
	failure,
	flagBool,
	flagCsv,
	flagList,
	flagString,
	parseArgs,
	Settings,
	success,
	usage,
} from "@kabane/extension";
import { z } from "zod";
import { RecipeActivity } from "./activity";
import { RecipeDispatcher } from "./dispatcher";
import { jobCommand } from "./job-command";
import { RecipeJobs } from "./job-source";
import { Jobs } from "./jobs";
import type { JobsHost } from "./jobs-host";
import { Kabane } from "./result";
import { settingsSchema } from "./run-command";
import { Runs } from "./runs";
import { runsCommand } from "./runs-command";
import type { Runtime } from "./runtime";
import { HcRuntime } from "./runtime-hc";

Kabane.bind({ result: { ok, err, tryCatch, trySync } });

const value = <T>(result: Result<T>): T => {
	if (!result.ok) throw result.error;
	return result.value;
};

let folder = "";
let home = "";
let project: ProjectScope;
let host: JobsHost;

const hostFor = (basePath: string): JobsHost => ({
	api: 1,
	kabane: { version: "test", executable: "/nonexistent/kabane" },
	record: createHostRecord(registeredTools, {
		basePath,
		actor: "tester",
		scopeRequired: false,
	}),
	store: createHostStore(
		() => basePath,
		() => ["jobs_runs", "jobs_jobs", "jobs_roots"],
		"jobs test",
	),
	scope: { detect: async () => ok(project), idOf: ScopeUri.getScopeId },
	harnessMode: "auto",
	device: "test",
	z,
	result: { ok, err, tryCatch, trySync },
	args: { flagBool, flagCsv, flagList, flagString },
	outcome: { success, conciseSuccess, failure, usage },
	settings: {
		fields: Settings.fields,
		groupsOf: Settings.groupsOf,
		lookOf: Settings.lookOf,
		options: Settings.options,
	},
	defineTool,
});

/** What hc would answer, by terminal: its state, and every start and stop asked. */
const scripted = () => {
	const states = new Map<string, Runs.State>();
	const started: Runtime.Start[] = [];
	const addresses = new Map<string, { name: string; run: string }>();
	const removed: string[] = [];
	const stopped: string[] = [];
	const got: string[] = [];
	const sent: { session: string; text: string }[] = [];
	const runtime: Runtime = {
		name: "hc",
		missing: () => undefined,
		start: async (start) => {
			started.push(start);
			const name = `${start.title}-${start.run.slice(-6).toLowerCase()}`;
			states.set(name, "running");
			const address = "t" + started.length;
			addresses.set(address, { name, run: start.run });
			return ok({ name, address });
		},
		inspect: async (address) => {
			const session = addresses.get(address);
			if (!session) return ok(undefined);
			return ok({
				...session,
				address,
				status: { state: states.get(session.name) ?? "ended" },
			});
		},
		remove: async (address) => {
			removed.push(address);
			addresses.delete(address);
			return ok(undefined);
		},
		get: async (session) => {
			got.push(session);
			return ok({ state: states.get(session) ?? "ended" });
		},
		stop: async (session) => {
			stopped.push(session);
			states.set(addresses.get(session)?.name ?? session, "ended");
			return ok(undefined);
		},
		send: async (session, text) => {
			sent.push({ session, text });
			return ok(undefined);
		},
	};
	return { runtime, states, started, stopped, got, sent, removed, addresses };
};

let issue: { id: string; shortId: string; title: string };

beforeEach(async () => {
	configureTestRuntime({ modules: [Runs.module(), Jobs.module()] });
	folder = realpathSync(mkdtempSync(join(tmpdir(), "jobs-board-")));
	home = join(folder, "home");
	const root = join(folder, "project");
	mkdirSync(home);
	mkdirSync(join(root, ".kabane/recipes"), { recursive: true });
	project = {
		root,
		scopeId: "board-test",
		name: "board-test",
		extensions: {},
		scopeUri: ScopeUri.format({ scopeId: "board-test" }),
	};
	value(await Planner.init(home));
	value(value(await withDb(home, (db) => Oplog.initDevice(db, "board"))));
	host = hostFor(home);
	const added = value(
		await Planner.addTask(home, { title: "Look into it", kind: "issue" }),
	);
	issue = {
		id: added.id,
		shortId: added.shortId ?? added.id,
		title: added.title,
	};
});

afterEach(() => {
	configureTestRuntime();
	rmSync(folder, { recursive: true, force: true });
});

const run = (id: string, overrides: Partial<Runs.Run> = {}): Runs.Run => ({
	id,
	recipe: { name: "research", hash: "abc123abc123" },
	target: { kind: "issue", id: issue.id },
	scope: project.scopeUri,
	dir: "",
	machine: "test",
	cwd: project.root,
	runtime: "hc",
	session: `research-${id.slice(-6).toLowerCase()}`,
	inputs: { depth: "quick" },
	state: "running",
	startedAt: "2026-11-16T10:00:00.000Z",
	...overrides,
});

const sourceWith = (runtime: Runtime) =>
	RecipeActivity.source({
		host,
		runtime,
		project: async () => ok(project),
		actor: "tester",
	});

describe("RecipeActivity", () => {
	it("maps each run state to the card the board draws, on the run's issue", () => {
		const statuses = Runs.STATES.map((state) => {
			const card = RecipeActivity.card(
				{
					run: run("01M7JT0TFJB7MF38VYDWCG0001", { state }),
					shortId: issue.shortId,
				},
				"test",
			);
			return [state, card.status, card.actions?.map((a) => a.id) ?? []];
		});
		expect(statuses).toEqual([
			["live", "unreported", ["stop"]],
			["running", "running", ["stop"]],
			["waiting", "paused", ["stop"]],
			["idle", "completed", ["stop"]],
			["error", "paused", ["stop"]],
			["failed", "failed", []],
			["ended", "completed", []],
		]);
		const card = RecipeActivity.card(
			{
				run: run("01M7JT0TFJB7MF38VYDWCG0001", { state: "waiting" }),
				shortId: issue.shortId,
			},
			"test",
		);
		expect(card).toMatchObject({
			kind: "runs",
			label: "research",
			taskId: issue.id,
			taskShortId: issue.shortId,
			detail: [
				"waiting",
				"depth=quick",
				"on test",
				"kabane runs attach 01M7JT0TFJB7MF38VYDWCG0001",
			],
		});
		// No tab: kabane does not render the terminal, `kabane runs attach` shows it.
		expect([card.tab, card.hasEvents]).toEqual([undefined, undefined]);
	});

	it("offers no stop on a run of another machine", () => {
		const other = RecipeActivity.card(
			{
				run: run("01M7JT0TFJB7MF38VYDWCG0001", { machine: "elsewhere" }),
				shortId: issue.shortId,
			},
			"test",
		);
		expect(other.actions).toBeUndefined();
	});

	it("lists targeted runs only, reconciled against the runtime, keeping ten at most once ended", async () => {
		const hc = scripted();
		const live = run("01M7JT0TFJB7MF38VYDWCG0100", {
			startedAt: "2026-11-16T12:00:00.000Z",
		});
		hc.states.set(live.session, "waiting");
		value(await Runs.insert(host, live, "t"));
		value(
			await Runs.insert(
				host,
				run("01M7JT0TFJB7MF38VYDWCG0101", { target: undefined }),
				"t",
			),
		);
		for (let at = 0; at < 12; at++)
			value(
				await Runs.insert(
					host,
					run(`01M7JT0TFJB7MF38VYDWCG02${String(at).padStart(2, "0")}`, {
						state: "ended",
						startedAt: `2026-11-16T10:${String(at).padStart(2, "0")}:00.000Z`,
					}),
					"t",
				),
			);
		const cards = value(await sourceWith(hc.runtime).load());
		expect(cards).toHaveLength(10);
		expect(cards[0]).toMatchObject({ id: live.id, status: "paused" });
		expect(cards.some((card) => card.id.endsWith("0101"))).toBe(false);
		// The reconcile wrote what hc said.
		const [stored] = value(await Runs.find(host, project.scopeUri, live.id));
		expect(stored?.state).toBe("waiting");
	});

	it("counts an idle run as finished, so idle runs past ten drop off", async () => {
		const hc = scripted();
		const live = run("01M7JT0TFJB7MF38VYDWCG0500", {
			startedAt: "2026-11-16T09:00:00.000Z",
		});
		hc.states.set(live.session, "running");
		value(await Runs.insert(host, live, "t"));
		for (let at = 0; at < 12; at++) {
			const idle = run(
				`01M7JT0TFJB7MF38VYDWCG06${String(at).padStart(2, "0")}`,
				{
					state: "idle",
					startedAt: `2026-11-16T10:${String(at).padStart(2, "0")}:00.000Z`,
				},
			);
			hc.states.set(idle.session, "idle");
			value(await Runs.insert(host, idle, "t"));
		}
		const cards = value(await sourceWith(hc.runtime).load());
		expect(cards).toHaveLength(10);
		expect(cards.some((card) => card.id === live.id)).toBe(true);
		// The newest nine idle runs stay; the three oldest drop off.
		expect(
			cards
				.filter((card) => card.status === "completed")
				.map((card) => card.id.slice(-2)),
		).toEqual(["11", "10", "09", "08", "07", "06", "05", "04", "03"]);
	});

	it("stops a run from its card through the runtime and reports the state after", async () => {
		const hc = scripted();
		const one = run("01M7JT0TFJB7MF38VYDWCG0500");
		value(await Runs.insert(host, one, "t"));
		hc.states.set(one.session, "running");
		const source = sourceWith(hc.runtime);
		const notice = value(await (source.act?.(one.id, "stop", {}) ?? ok("")));
		expect(notice).toBe(`stopped run ${one.id}; it is ended`);
		expect(hc.stopped).toEqual([one.session]);
		const card = value(await (source.card?.(one.id) ?? ok(null)));
		expect([card?.status, card?.detail[0]]).toEqual(["completed", "ended"]);
		expect(card?.actions).toBeUndefined();
		const again = await (source.act?.(one.id, "stop", {}) ?? ok(""));
		expect(again.ok).toBe(false);
	});

	it("offers stop on a run with no terminal yet, and the hc adapter answers it", async () => {
		const starting = run("01M7JT0TFJB7MF38VYDWCG0501", {
			session: Runs.STARTING,
			state: "live",
		});
		value(await Runs.insert(host, starting, "t"));
		const source = sourceWith(HcRuntime.runtime(host.z));
		const card = value(await (source.card?.(starting.id) ?? ok(null)));
		expect(card?.actions?.map((action) => action.id)).toEqual(["stop"]);
		const stopped = await (source.act?.(starting.id, "stop", {}) ?? ok(""));
		expect(stopped.ok ? stopped.value : stopped.error.message).toBe(
			"This run has no terminal: its start never recorded one",
		);
	});
});

it("reconcile leaves a run with no session yet as recorded, without asking the runtime", async () => {
	const hc = scripted();
	const starting = run("01M7JT0TFJB7MF38VYDWCG0600", {
		session: Runs.STARTING,
		state: "live",
	});
	value(await Runs.insert(host, starting, "t"));
	expect(
		value(await Runs.reconcile(host, hc.runtime, [starting], "t")),
	).toEqual([starting]);
	expect(hc.got).toEqual([]);
});

/** A project skill with nothing in it but its name: kabane only names it to the harness. */
const skill = (root: string, name: string) => {
	mkdirSync(join(root, ".agents/skills", name), { recursive: true });
	writeFileSync(
		join(root, ".agents/skills", name, "SKILL.md"),
		`---\nname: ${name}\ndescription: ${name}\n---\n`,
	);
};

/** Recipe `name`, and the skill it names after itself. */
const recipe = (name: string, text: string) => {
	writeFileSync(join(project.root, ".kabane/recipes", `${name}.md`), text);
	skill(project.root, name);
};

const RESEARCH = `---
description: Research an issue
target: issue
inputs:
  depth:
    options: [quick, medium, thorough]
    default: medium
  rounds:
    type: number
    default: 2
---
`;

// `harness` is `jobs.harness` as a global setting; unset, the setting is absent.
const dispatcherWith = (runtime: Runtime, harness?: string[]) =>
	RecipeDispatcher.make({
		host,
		runtime,
		project: async () => ok(project),
		settings: settingsSchema(z),
		ctx: {
			cwd: project.root,
			actor: "tester",
			settings: Settings.port(async () =>
				ok(
					harness === undefined
						? []
						: [{ layer: "global", label: "test", value: { harness } }],
				),
			),
		},
	});

describe("RecipeDispatcher", () => {
	it("offers each recipe that targets an issue, its harness then its inputs one to one, and a broken one unsatisfiable", async () => {
		recipe("research", RESEARCH);
		recipe("tidy", "---\ndescription: No target\n---\n");
		recipe(
			"ask",
			"---\ntarget: issue\ninputs:\n  focus:\n    required: true\n---\n",
		);
		recipe("broken", "---\ntarget: issue\ninputs: [\n---\n");
		// A `:` in the file's name: the trigger is named from the file, not from its error's text.
		recipe("odd:name", "---\ntarget: issue\ninputs: [\n---\n");
		const triggers = value(
			await dispatcherWith(scripted().runtime).triggers(issue.id),
		);
		expect(
			triggers.map(({ id, label, satisfiable }) => [id, label, satisfiable]),
		).toEqual([
			["recipe:ask", "ask", true],
			["recipe:research", "research", true],
			["recipe:broken", "broken", false],
			["recipe:odd:name", "odd:name", false],
		]);
		const [ask, research, broken] = triggers;
		expect(Object.keys(research?.inputs ?? {})).toEqual([
			"@harness",
			"depth",
			"rounds",
		]);
		expect(research).toMatchObject({
			description: "Research an issue",
			inputs: {
				"@harness": {
					type: "string",
					required: true,
					default: "claude",
					label: "harness",
					hint: "kabane's default; the prompt is added as its last word",
				},
				depth: {
					type: "string",
					options: ["quick", "medium", "thorough"],
					default: "medium",
					required: false,
				},
				rounds: { type: "number", default: 2, required: false },
			},
			// Beside the form's settings: the skill the run will use, and where it is.
			preview: [
				[
					{ text: "Uses the ", tone: "muted" },
					{ text: "research", bold: true },
					{ text: " skill", tone: "muted" },
				],
				[{ text: ".agents/skills/research/SKILL.md", tone: "muted" }],
			],
		});
		// A required text input is a row the human fills in, not a reason to refuse.
		expect(ask?.inputs.focus).toEqual({ type: "string", required: true });
		expect(ask?.hint).toBeUndefined();
		expect(broken?.hint).toStartWith(
			".kabane/recipes/broken.md: the frontmatter is not YAML",
		);
	});

	it("offers nothing on a human task", async () => {
		recipe("research", RESEARCH);
		const errand = value(
			await Planner.addTask(home, { title: "errand", kind: "task" }),
		);
		expect(
			value(await dispatcherWith(scripted().runtime).triggers(errand.id)),
		).toEqual([]);
	});

	it("starts the run with the form's inputs, records it on the issue and names it in the notice", async () => {
		recipe("research", RESEARCH);
		const hc = scripted();
		const notice = value(
			await dispatcherWith(hc.runtime).dispatch(
				"recipe:research",
				{ ...issue, brief: "" },
				{ depth: "thorough", rounds: 3 },
				["depth", "rounds"],
			),
		);
		const [stored] = value(await Runs.list(host, project.scopeUri));
		expect(stored).toMatchObject({
			recipe: { name: "research" },
			target: { kind: "issue", id: issue.id },
			inputs: { depth: "thorough", rounds: 3 },
			state: "live",
		});
		expect(notice).toBe(
			`started run ${stored?.id} (research on ${issue.shortId}) with claude  (kabane's default) · kabane runs attach ${stored?.id}`,
		);
		expect(hc.started[0]?.argv.at(-1)).toEndWith(
			`\n\nUse the research skill.\nTarget: ${issue.shortId} ("${issue.title}")\ndepth: thorough\nrounds: 3`,
		);
		expect(hc.started[0]?.argv.slice(0, -1)).toEqual(["claude"]);
		expect(stored?.harness).toEqual(["claude"]);
	});

	it("shows the recipe's harness over the setting, and starts what the form shows, edited or not", async () => {
		recipe(
			"probe",
			"---\ntarget: issue\nharness: [sh, -c, 'echo recipe']\ninputs:\n  topic:\n    required: true\n  depth:\n    type: number\n---\n",
		);
		const hc = scripted();
		const board = dispatcherWith(hc.runtime, ["sh", "-c", "echo setting"]);
		const [probe] = value(await board.triggers(issue.id));
		expect(probe?.inputs["@harness"]).toMatchObject({
			default: "sh -c 'echo recipe'",
			hint: "from the recipe; the prompt is added as its last word",
		});
		const target = { ...issue, brief: "" };
		const shown = value(
			await board.dispatch(
				"recipe:probe",
				target,
				{ "@harness": "sh -c 'echo recipe'", topic: "auth", depth: "3" },
				["topic", "depth"],
			),
		);
		expect(shown).toContain("with sh -c 'echo recipe'  (from the recipe)");
		expect(hc.started[0]?.argv.slice(0, -1)).toEqual([
			"sh",
			"-c",
			"echo recipe",
		]);
		// A number typed as text arrives converted, as `--input` converts it.
		expect(hc.started[0]?.argv.at(-1)).toEndWith("\ntopic: auth\ndepth: 3");
		const edited = value(
			await board.dispatch(
				"recipe:probe",
				target,
				{ "@harness": "sh -c 'echo edited'", topic: "auth", depth: "" },
				["@harness", "topic"],
			),
		);
		expect(edited).toContain("with sh -c 'echo edited'  (set at launch)");
		expect(hc.started[1]?.argv.slice(0, -1)).toEqual([
			"sh",
			"-c",
			"echo edited",
		]);
		const runs = value(await Runs.list(host, project.scopeUri));
		expect(runs.map((run) => run.harness?.at(-1))).toEqual([
			"echo edited",
			"echo recipe",
		]);
		// A recipe that names no harness falls to the setting.
		recipe("plain", "---\ntarget: issue\n---\n");
		const plain = value(await board.triggers(issue.id)).find(
			(t) => t.id === "recipe:plain",
		);
		expect(plain?.inputs["@harness"]).toMatchObject({
			default: "sh -c 'echo setting'",
			hint: "from jobs.harness; the prompt is added as its last word",
		});
	});
});

describe("kabane runs send", () => {
	it("types into a waiting run like any other", async () => {
		const sends: string[] = [];
		const runtime: Runtime = {
			...scripted().runtime,
			send: async (_session, text) => {
				sends.push(text);
				return ok(undefined);
			},
		};
		const waiting = run("01M7JT0TFJB7MF38VYDWCG0400", { state: "waiting" });
		value(await Runs.insert(host, waiting, "t"));
		const outcome = await runsCommand(host, runtime).run(
			parseArgs(["send", waiting.id, "hi", "there"]),
			{
				home,
				store: home,
				cwd: project.root,
				actor: "tester",
				harnessMode: "auto",
				device: "test",
				settings: Settings.port(async () => ok([])),
			},
		);
		expect([outcome.exitCode, outcome.text]).toEqual([
			0,
			`Sent to ${waiting.session}.`,
		]);
		expect(sends).toEqual(["hi there"]);
	});
});

describe("a run's device", () => {
	const ctx = {
		home: "",
		store: "",
		cwd: "",
		actor: "tester",
		harnessMode: "auto" as const,
		device: "test",
		settings: Settings.port(async () => ok([])),
	};
	const send = (runtime: Runtime, id: string) =>
		runsCommand(host, runtime).run(parseArgs(["send", id, "hi"]), {
			...ctx,
			home,
			store: home,
			cwd: project.root,
		});
	const machines = async () =>
		value(await Runs.list(host, project.scopeUri)).map((r) => [
			r.id,
			r.machine,
		]);
	const restamps = async () =>
		value(
			await withDb(home, (db) =>
				db
					.query<{ n: number }, []>(
						"SELECT count(*) AS n FROM sync_oplog WHERE tbl = 'jobs_runs' AND op = 'update'",
					)
					.get(),
			),
		)?.n;

	it("reaches a run stamped with the device id, whatever the OS hostname says", async () => {
		const hc = scripted();
		const mine = run("01M7JT0TFJB7MF38VYDWCG0700", { machine: "test" });
		hc.states.set(mine.session, "running");
		value(await Runs.insert(host, mine, "t"));
		const outcome = await send(hc.runtime, mine.id);
		expect([outcome.exitCode, hc.sent]).toEqual([
			0,
			[{ session: mine.session, text: "hi" }],
		]);
	});

	it("restamps a run recorded with a hostname when the runtime here has its session, and operates it", async () => {
		const hc = scripted();
		const legacy = run("01M7JT0TFJB7MF38VYDWCG0701", {
			machine: "dpp-bp-mpro16.local",
			state: "running",
		});
		hc.states.set(legacy.session, "waiting");
		value(await Runs.insert(host, legacy, "t"));
		const outcome = await send(hc.runtime, legacy.id);
		expect(outcome.exitCode).toBe(0);
		expect(hc.sent).toEqual([{ session: legacy.session, text: "hi" }]);
		expect(await machines()).toEqual([[legacy.id, "test"]]);
		// Both writes are recorded, so the move replicates: the machine, then the state hc reported.
		expect(await restamps()).toBe(2);
		expect(value(await Runs.list(host, project.scopeUri))[0]?.state).toBe(
			"waiting",
		);
	});

	it("refuses a run of another machine whose session the runtime here does not have, and leaves it", async () => {
		const hc = scripted();
		const foreign = run("01M7JT0TFJB7MF38VYDWCG0702", {
			machine: "Mac.localdomain",
		});
		value(await Runs.insert(host, foreign, "t"));
		const outcome = await send(hc.runtime, foreign.id);
		expect([outcome.exitCode, outcome.text]).toEqual([
			1,
			`Error: Run ${foreign.id} runs on Mac.localdomain, not on this device (test); send it there`,
		]);
		expect(hc.got).toEqual([foreign.session]);
		expect(hc.sent).toEqual([]);
		expect(await machines()).toEqual([[foreign.id, "Mac.localdomain"]]);
		expect(await restamps()).toBe(0);
	});

	it("on the board, claims a hostname-stamped run hc has and offers its stop; another device's stays as recorded", async () => {
		const hc = scripted();
		const legacy = run("01M7JT0TFJB7MF38VYDWCG0703", {
			machine: "dpp-bp-mpro16",
		});
		const foreign = run("01M7JT0TFJB7MF38VYDWCG0704", { machine: "studio" });
		hc.states.set(legacy.session, "running");
		value(await Runs.insert(host, legacy, "t"));
		value(await Runs.insert(host, foreign, "t"));
		const cards = value(await sourceWith(hc.runtime).load());
		const byId = new Map(cards.map((card) => [card.id, card]));
		expect(byId.get(legacy.id)?.actions?.map((a) => a.id)).toEqual(["stop"]);
		expect(byId.get(legacy.id)?.detail).toContain("on test");
		expect(byId.get(foreign.id)?.actions).toBeUndefined();
		expect(byId.get(foreign.id)?.detail).toContain("on studio");
		expect(Object.fromEntries(await machines())).toEqual({
			[legacy.id]: "test",
			[foreign.id]: "studio",
		});
	});
});

describe("RecipeJobs", () => {
	// A job in another folder than the board's project, as JSEC-1 lives in the vault.
	const vaultJob = async (session: Jobs.Session = "fresh", check?: string) => {
		const vault = join(folder, "vault");
		mkdirSync(join(vault, ".kabane/recipes"), { recursive: true });
		writeFileSync(
			join(vault, ".kabane/recipes/tidy.md"),
			"---\ndescription: Tidy\ninputs:\n  depth:\n    default: quick\n---\n",
		);
		skill(vault, "tidy");
		const scopeUri = ScopeUri.format({ scopeId: "vault" });
		value(await Jobs.setRoot(host, scopeUri, vault));
		const task = value(
			await Planner.addTask(home, {
				title: "Keep the wiki tidy",
				kind: "job",
				scopeUri,
				state: "next",
			}),
		);
		value(
			await Jobs.insert(
				host,
				{
					taskId: task.id,
					schedule: "0 9 * * *",
					recipe: "tidy",
					inputs: { depth: "quick" },
					harness: ["sh", "-c", "true"],
					session,
					...(check === undefined ? {} : { check }),
					createdAt: "2026-11-16T08:00:00.000Z",
				},
				"tester",
			),
		);
		return { task, vault, scopeUri };
	};

	it("offers run now on a job, and fires it in the job's own folder", async () => {
		const { task, vault, scopeUri } = await vaultJob();
		const hc = scripted();
		const dispatcher = dispatcherWith(hc.runtime);
		expect(
			value(await dispatcher.triggers(task.id)).map(({ id, satisfiable }) => [
				id,
				satisfiable,
			]),
		).toEqual([["job:run", true]]);
		const notice = value(
			await dispatcher.dispatch("job:run", {
				id: task.id,
				shortId: task.shortId ?? task.id,
				title: task.title,
				brief: "",
			}),
		);
		const [stored] = value(await Runs.list(host, scopeUri));
		expect(stored).toMatchObject({
			recipe: { name: "tidy" },
			target: { kind: "job", id: task.id },
			cwd: vault,
		});
		expect(notice).toContain(`started run ${stored?.id} (tidy)`);
		expect(hc.started[0]?.argv.slice(0, 3)).toEqual(["sh", "-c", "true"]);
	});

	it("describes the jobs asked for: schedule, next fire, folder and runs with their attach command", async () => {
		const { task, vault } = await vaultJob();
		const hc = scripted();
		value(
			await dispatcherWith(hc.runtime).dispatch("job:run", {
				id: task.id,
				shortId: task.shortId ?? task.id,
				title: task.title,
				brief: "",
			}),
		);
		const [session] = hc.states.keys();
		if (session) hc.states.set(session, "waiting");
		const facts = value(
			await RecipeJobs.source({
				host,
				runtime: hc.runtime,
				settings: settingsSchema(z),
				actor: "tester",
			}).facts([task.id, issue.id]),
		);
		expect(Object.keys(facts)).toEqual([task.id]);
		const described = facts[task.id];
		expect(described).toMatchObject({
			schedule: "0 9 * * *",
			recipe: "tidy",
			inputs: { depth: "quick" },
			harness: ["sh", "-c", "true"],
			session: "fresh",
			folder: vault,
		});
		// Fired just now, so it next fires at the schedule's first nine o'clock after this fire.
		expect(new Date(described?.next ?? "").getHours()).toBe(9);
		const [latest] = described?.runs ?? [];
		expect(latest).toMatchObject({
			state: "waiting",
			open: `kabane runs attach ${latest?.id}`,
		});
	});

	it("wakes a kept job's idle terminal with the prompt, and starts one once it has ended", async () => {
		const { task, scopeUri } = await vaultJob("keep");
		const hc = scripted();
		const dispatcher = dispatcherWith(hc.runtime);
		const fire = () =>
			dispatcher.dispatch("job:run", {
				id: task.id,
				shortId: task.shortId ?? task.id,
				title: task.title,
				brief: "",
			});
		value(await fire());
		const [first] = value(await Runs.list(host, scopeUri));
		if (!first) throw new Error("the first fire recorded no run");
		hc.states.set(first.session, "idle");
		const woke = value(await fire());
		expect(woke).toContain(`woke run ${first.id}`);
		expect(hc.started).toHaveLength(1);
		expect(hc.stopped).toEqual([]);
		expect(hc.sent).toEqual([
			{ session: "t1", text: hc.started[0]?.argv.at(-1) ?? "" },
		]);
		expect(value(await Runs.list(host, scopeUri))).toHaveLength(1);
		hc.states.set(first.session, "ended");
		expect(value(await fire())).toContain("started run");
		expect(hc.started).toHaveLength(2);
		expect(value(await Runs.list(host, scopeUri))).toHaveLength(2);
	});

	describe("job tick", () => {
		/** `kabane job <argv>` as the CLI runs it, from the board's project. */
		let onAttention: string | undefined;
		beforeEach(() => {
			onAttention = undefined;
		});
		const job = async (runtime: Runtime, ...argv: string[]) =>
			jobCommand(host, settingsSchema(z), runtime).run(parseArgs(argv), {
				home,
				store: home,
				cwd: project.root,
				actor: "tester",
				harnessMode: "auto",
				device: "test",
				settings: Settings.port(async () =>
					ok(
						onAttention
							? [{ layer: "global", label: "test", value: { onAttention } }]
							: [],
					),
				),
			});
		const startedJob = async (session: Jobs.Session = "fresh") => {
			const { task, vault, scopeUri } = await vaultJob(session);
			const hc = scripted();
			await job(hc.runtime, "run", task.id);
			const [first] = value(await Runs.list(host, scopeUri));
			if (!first) throw new Error("job recorded no run");
			const latest = async () =>
				value(await Runs.find(host, scopeUri, first.id))[0];
			return {
				...hc,
				task,
				vault,
				scopeUri,
				first,
				latest,
				tick: () => job(hc.runtime, "tick"),
			};
		};

		it("finishes an idle fresh job between fires, after attention and before removing its screen", async () => {
			const hc = await startedJob();
			hc.states.set(hc.first.session, "idle");
			onAttention = 'echo "$KABANE_ATTENTION:$KABANE_RUN_STATE" >> hook';
			const remove = hc.runtime.remove;
			hc.runtime.remove = async (address) => {
				expect(readFileSync(join(hc.vault, "hook"), "utf8")).toBe(
					"finished:idle\n",
				);
				expect(await hc.latest()).toMatchObject({
					state: "ended",
					endedAt: expect.any(String),
				});
				return remove?.(address) ?? err(new Error("missing remove"));
			};
			expect((await hc.tick()).text).toContain("jobs.onAttention ran");
			expect((await hc.tick()).text).toBe("");
			expect(hc.started).toHaveLength(1);
			expect(hc.stopped).toEqual(["t1"]);
			expect(hc.removed).toEqual(["t1"]);
			expect(readFileSync(join(hc.vault, "hook"), "utf8")).toBe(
				"finished:idle\n",
			);
		});

		it.each(Jobs.SESSIONS)(
			"removes a clean %s exit even when the board recorded it first",
			async (session) => {
				const hc = await startedJob(session);
				hc.states.set(hc.first.session, "ended");
				const source = RecipeJobs.source({
					host,
					runtime: hc.runtime,
					settings: settingsSchema(z),
					actor: "tester",
				});
				const facts = value(await source.facts([hc.task.id]));
				expect(facts[hc.task.id]?.runs[0]?.state).toBe("ended");
				await hc.tick();
				expect(hc.stopped).toEqual([]);
				expect(hc.removed).toEqual(["t1"]);
			},
		);

		it.each(["live", "running", "waiting", "error"] as const)(
			"leaves %s sessions alone",
			async (state) => {
				const hc = await startedJob();
				hc.states.set(hc.first.session, state);
				await hc.tick();
				expect((await hc.latest())?.state).toBe(state);
				expect(hc.stopped).toEqual([]);
				expect(hc.removed).toEqual([]);
			},
		);

		it("keeps the idle conversation for the next fire", async () => {
			const hc = await startedJob("keep");
			hc.states.set(hc.first.session, "idle");
			await hc.tick();
			await job(hc.runtime, "run", hc.task.id);
			expect(hc.sent[0]?.session).toBe("t1");
			expect(hc.stopped).toEqual([]);
			expect(hc.removed).toEqual([]);
		});

		it.each(Jobs.SESSIONS)(
			"retains a failed %s terminal with its screen, reason and one notification",
			async (session) => {
				const hc = await startedJob(session);
				const inspect = hc.runtime.inspect;
				hc.runtime.inspect = async (address) => {
					const now = value(await inspect(address));
					return ok(
						now && {
							...now,
							status: { state: "failed", reason: "exit code 5" },
						},
					);
				};
				onAttention = 'echo "$KABANE_ATTENTION:$KABANE_RUN_STATE" >> hook';
				await hc.tick();
				await hc.tick();
				expect(await hc.latest()).toMatchObject({
					state: "failed",
					reason: "exit code 5",
				});
				expect(readFileSync(join(hc.vault, "hook"), "utf8")).toBe(
					"error:failed\n",
				);
				expect(hc.removed).toEqual([]);
			},
		);

		it.each(["resumed", "turn", "renamed", "relabelled", "replaced"])(
			"does not stop a terminal %s after observation",
			async (change) => {
				const hc = await startedJob();
				hc.states.set(hc.first.session, "idle");
				const inspect = hc.runtime.inspect;
				let calls = 0;
				hc.runtime.inspect = async (address) => {
					const now = value(await inspect(address));
					if (!now || ++calls === 1) return ok(now);
					if (change === "resumed") now.status.state = "running";
					if (change === "turn") now.turn = 2;
					if (change === "renamed") now.name = "other";
					if (change === "relabelled") now.run = "someone-else";
					if (change === "replaced") now.address = "t2";
					return ok(now);
				};
				await hc.tick();
				expect(hc.stopped).toEqual([]);
				expect(hc.removed).toEqual([]);
			},
		);

		it("retries removal without repeating the stop or blocking a due job", async () => {
			const hc = await startedJob();
			const other = await vaultJob();
			hc.states.set(hc.first.session, "idle");
			const remove = hc.runtime.remove;
			hc.runtime.remove = async () => err(new Error("rm failed"));
			const first = await hc.tick();
			expect(first.text).toContain("rm failed");
			expect(first.text).toContain(`${other.task.shortId}: started run`);
			expect((await hc.latest())?.state).toBe("ended");
			hc.runtime.remove = remove;
			await hc.tick();
			await hc.tick();
			expect(hc.stopped).toEqual(["t1"]);
			expect(hc.removed).toEqual(["t1"]);
		});

		it("reports a failed stop and keeps a failed exit after the retry", async () => {
			const hc = await startedJob();
			hc.states.set(hc.first.session, "idle");
			hc.runtime.stop = async () => err(new Error("stop failed"));
			expect((await hc.tick()).text).toContain("stop failed");
			hc.runtime.stop = async () => {
				hc.states.set(hc.first.session, "failed");
				return ok(undefined);
			};
			await hc.tick();
			expect((await hc.latest())?.state).toBe("failed");
			expect(hc.removed).toEqual([]);
		});

		it("never removes a still-live terminal when a stop takes time", async () => {
			const hc = await startedJob();
			hc.states.set(hc.first.session, "idle");
			hc.runtime.stop = async () => ok(undefined);
			await hc.tick();
			expect(hc.removed).toEqual([]);
			hc.states.set(hc.first.session, "ended");
			await hc.tick();
			expect(hc.removed).toEqual(["t1"]);
		});

		it("does not adopt manual job targets, old archives or foreign runs, even at replacement", async () => {
			const hc = await startedJob();
			hc.states.set(hc.first.session, "ended");
			await hc.tick();
			for (const [name, state] of [
				["manual", "idle"],
				["old", "ended"],
				["foreign", "idle"],
			] as const) {
				const id = Runs.newId();
				value(
					await Runs.insert(
						host,
						{
							...hc.first,
							id,
							state,
							session: name,
							machine: name === "foreign" ? "elsewhere" : host.device,
						},
						"tester",
					),
				);
				hc.states.set(name, state);
				hc.addresses.set(name, { name, run: id });
			}
			await hc.tick();
			await job(hc.runtime, "run", hc.task.id);
			expect(hc.started).toHaveLength(2);
			expect(hc.removed).toEqual(["t1"]);
			expect(hc.stopped).toEqual([]);
			expect(hc.got).not.toContain("foreign");
			expect(hc.got).not.toContain("old");
		});

		const firedAt = async (id: string) =>
			value(await Jobs.all(host)).find((j) => j.taskId === id)?.lastFiredAt;

		it("starts the due run when the check exits 0, in the job's folder with its env", async () => {
			const { vault, scopeUri } = await vaultJob(
				"fresh",
				'test "$KABANE_JOB_TITLE" = "Keep the wiki tidy" && test -e go',
			);
			writeFileSync(join(vault, "go"), "");
			const hc = scripted();
			const tick = await job(hc.runtime, "tick");
			const [stored] = value(await Runs.list(host, scopeUri));
			expect(tick.text).toContain(`started run ${stored?.id} (tidy)`);
			expect(hc.started).toHaveLength(1);
		});

		it("skips the slot when the check fails: no run, one line, the fire spent", async () => {
			const { task, scopeUri } = await vaultJob("fresh", "false");
			const hc = scripted();
			const tick = await job(hc.runtime, "tick");
			expect(tick.text).toBe(`${task.shortId}: check exited 1, skipped`);
			expect(hc.started).toEqual([]);
			expect(value(await Runs.list(host, scopeUri))).toEqual([]);
			expect(await firedAt(task.id)).toBeDefined();
			// Spent: the next tick before the next slot neither runs the check nor says anything.
			expect((await job(hc.runtime, "tick")).text).toBe("");
		});

		it("says the check's last stderr line, so a tick by hand shows why", async () => {
			const { task } = await vaultJob(
				"fresh",
				"echo checking >&2; echo nothing to do >&2; exit 3",
			);
			const tick = await job(scripted().runtime, "tick");
			expect(tick.text).toBe(
				`${task.shortId}: check exited 3, skipped: nothing to do`,
			);
		});

		it("is not run while the job's last run is still going", async () => {
			const { task, vault, scopeUri } = await vaultJob("fresh", "touch ran");
			const hc = scripted();
			await job(hc.runtime, "run", task.id);
			const [first] = value(await Runs.list(host, scopeUri));
			value(
				await Jobs.setFired(host, task.id, "2026-11-16T08:00:00.000Z", "t"),
			);
			const tick = await job(hc.runtime, "tick");
			expect(tick.text).toBe(
				`${task.shortId}: skipped, run ${first?.id} is still running`,
			);
			expect(existsSync(join(vault, "ran"))).toBe(false);
		});

		it("is ignored by job run: the human asked for the run", async () => {
			const { task, scopeUri } = await vaultJob("fresh", "false");
			const hc = scripted();
			const ran = await job(hc.runtime, "run", task.id);
			expect(ran.text).toContain("started run");
			expect(value(await Runs.list(host, scopeUri))).toHaveLength(1);
		});

		it("is set by job add and job edit, cleared by --check none, and shown by job show", async () => {
			const hc = scripted();
			const added = await job(
				hc.runtime,
				"add",
				"--title",
				"t",
				"--schedule",
				"* * * * *",
				"--request",
				"x",
				"--check",
				"test -e go",
			);
			expect(added.text).toContain("only when `test -e go` exits 0");
			const [stored] = value(await Jobs.all(host));
			if (!stored) throw new Error("job add stored no row");
			expect(stored.check).toBe("test -e go");
			expect((await job(hc.runtime, "show", stored.taskId)).text).toContain(
				"check     test -e go  (a due fire runs only when it exits 0)",
			);
			const edited = await job(
				hc.runtime,
				"edit",
				stored.taskId,
				"--check",
				"none",
			);
			expect(edited.text).toContain("no check");
			expect(value(await Jobs.all(host))[0]?.check).toBeUndefined();
			expect((await job(hc.runtime, "show", stored.taskId)).text).toContain(
				"check     none",
			);
		});
	});
});

describe("kabane runs prune", () => {
	/** hc's terminals, by address: what `held`, `get`, `stop` and `remove` see, and each call made. */
	const terminals = () => {
		type Terminal = Runtime.Held & { removed?: boolean };
		const held: Terminal[] = [];
		const calls: string[] = [];
		const find = (t: string) =>
			held.find((one) => !one.removed && (one.address === t || one.name === t));
		const runtime: Runtime = {
			...scripted().runtime,
			get: async (t) => {
				calls.push(`get ${t}`);
				return ok(find(t)?.status ?? { state: "ended" });
			},
			stop: async (t) => {
				calls.push(`stop ${t}`);
				const one = find(t);
				if (one) one.status = { state: "ended" };
				return ok(undefined);
			},
			held: async (names?: readonly string[]) => {
				calls.push("held");
				return ok(
					held.filter(
						(one) =>
							!one.removed && (names === undefined || names.includes(one.name)),
					),
				);
			},
			read: async (t) => {
				calls.push(`read ${t}`);
				return ok(`screen of ${find(t)?.address}`);
			},
			remove: async (t) => {
				calls.push(`remove ${t}`);
				const one = find(t);
				if (one && !Runs.finished(one.status.state))
					return err(
						new Error(`hc rm failed (exit 1): ${t} is live; kill it first`),
					);
				if (one) one.removed = true;
				return ok(undefined);
			},
		};
		return { runtime, held, calls };
	};

	const prune = (runtime: Runtime, ...argv: string[]) =>
		runsCommand(host, runtime).run(parseArgs(["prune", ...argv]), {
			home,
			store: home,
			cwd: project.root,
			actor: "tester",
			harnessMode: "auto",
			device: "test",
			settings: Settings.port(async () => ok([])),
		});

	it("refuses a valued, unknown or value-swallowing flag before it reads or removes anything", async () => {
		const hc = terminals();
		const ended = run("01M7JT0TFJB7MF38VYDWCG0900", { state: "ended" });
		value(await Runs.insert(host, ended, "t"));
		hc.held.push({
			address: "t1",
			name: ended.session,
			run: ended.id,
			status: { state: "ended" },
		});
		for (const argv of [
			["--dry-run=true"],
			["--dry-run=false"],
			["--dryrun"],
			["--dry-run", "now"],
			["--all=yes"],
			["--scope", "elsewhere"],
		]) {
			const outcome = await prune(hc.runtime, ...argv);
			expect([argv, outcome.exitCode]).toEqual([argv, 2]);
		}
		expect(hc.calls).toEqual([]);
		expect(hc.held[0]?.removed).toBeUndefined();
		const previewed = await prune(hc.runtime, "--dry-run", "--all");
		expect(previewed.exitCode).toBe(0);
		expect(previewed.text).toStartWith(`Would remove ${ended.session} (t1)`);
		expect(hc.held[0]?.removed).toBeUndefined();
	});
	it("asks hc only for the sessions of this project's runs, and nothing when it has none", async () => {
		const hc = terminals();
		const names: (readonly string[])[] = [];
		const runtime: Runtime = {
			...hc.runtime,
			held: (asked) => {
				names.push(asked);
				return hc.runtime.held?.(asked) ?? Promise.resolve(ok([]));
			},
		};
		const empty = await prune(runtime);
		expect([empty.exitCode, names]).toEqual([0, []]);
		const mine = run("01M7JT0TFJB7MF38VYDWCG0910", { state: "ended" });
		value(await Runs.insert(host, mine, "t"));
		value(
			await Runs.insert(
				host,
				run("01M7JT0TFJB7MF38VYDWCG0911", { scope: "kabane://scope/other" }),
				"t",
			),
		);
		await prune(runtime, "--dry-run");
		expect(names).toEqual([[mine.session]]);
	});
	it("keeps an idle agent whose issue reopened after the listing judged it, and stops nothing", async () => {
		const hc = terminals();
		const idle = run("01M7JT0TFJB7MF38VYDWCG0920", { state: "idle" });
		value(await Runs.insert(host, idle, "t"));
		hc.held.push({
			address: "t2",
			name: idle.session,
			run: idle.id,
			status: { state: "idle" },
		});
		value(await Planner.updateTask(home, issue.id, { state: "done" }));
		// The issue reopens once prune has listed the terminal and judged it.
		let reads = 0;
		const runtime: Runtime = {
			...hc.runtime,
			held: async (names) => {
				if (++reads === 2)
					value(await Planner.updateTask(home, issue.id, { state: "next" }));
				return hc.runtime.held?.(names) ?? ok([]);
			},
		};
		const outcome = await prune(runtime);
		expect(outcome.exitCode).toBe(0);
		expect(outcome.text).toStartWith(`Kept ${idle.session} (t2)`);
		expect(outcome.text).toContain(`${issue.shortId} is next`);
		expect(
			hc.calls.filter((c) => !c.startsWith("get") && c !== "held"),
		).toEqual([]);
	});

	it("keeps the terminal and fails when its issue cannot be read, instead of calling it absent", async () => {
		const hc = terminals();
		const ended = run("01M7JT0TFJB7MF38VYDWCG0930", { state: "ended" });
		value(await Runs.insert(host, ended, "t"));
		hc.held.push({
			address: "t3",
			name: ended.session,
			run: ended.id,
			status: { state: "ended" },
		});
		const broken: JobsHost = {
			...host,
			record: {
				...host.record,
				get: async () => err(new Error("tasks: a row kabane cannot read")),
			},
		};
		const outcome = await runsCommand(broken, hc.runtime).run(
			parseArgs(["prune"]),
			{
				home,
				store: home,
				cwd: project.root,
				actor: "tester",
				harnessMode: "auto",
				device: "test",
				settings: Settings.port(async () => ok([])),
			},
		);
		expect(outcome.exitCode).toBe(1);
		expect(outcome.text).toContain(
			`Could not remove ${ended.session} (t3) of run ${ended.id} (research on ${issue.id}): reading ${issue.id} failed, so the terminal stays: tasks: a row kabane cannot read.`,
		);
		expect(outcome.text).not.toContain("not on this device");
		expect(hc.held[0]?.removed).toBeUndefined();
	});
	it("records the failure it saw, and keeps a recorded one, when a terminal goes during prune", async () => {
		const hc = terminals();
		const exit7 = { state: "failed", reason: "exit code 7" } as const;
		// One run already records its failure; the other was never listed since its program ended.
		const recorded = run("01M7JT0TFJB7MF38VYDWCG0940", exit7);
		const unlisted = run("01M7JT0TFJB7MF38VYDWCG0941", { state: "live" });
		for (const [one, address] of [
			[recorded, "t4"],
			[unlisted, "t5"],
		] as const) {
			value(await Runs.insert(host, one, "t"));
			hc.held.push({
				address,
				name: one.session,
				run: one.id,
				status: exit7,
			});
		}
		// Each terminal is removed by hand once prune has listed it.
		let reads = 0;
		const runtime: Runtime = {
			...hc.runtime,
			held: async (names) => {
				if (++reads > 1) for (const one of hc.held) one.removed = true;
				return hc.runtime.held?.(names) ?? ok([]);
			},
		};
		const outcome = await prune(runtime);
		expect(outcome.exitCode).toBe(0);
		expect(outcome.text).toContain(
			`Removed ${recorded.session} (t4) of run ${recorded.id} (research on ${issue.shortId}): its terminal was already removed.`,
		);
		const stored = value(await Runs.list(host, project.scopeUri));
		expect(stored.map(({ id, state, reason }) => [id, state, reason])).toEqual([
			[unlisted.id, "failed", "exit code 7"],
			[recorded.id, "failed", "exit code 7"],
		]);
		expect(hc.calls.filter((c) => c.startsWith("remove"))).toEqual([]);
	});

	it("records a finish before it removes the terminal, and removes only the run's own", async () => {
		const hc = terminals();
		const live = run("01M7JT0TFJB7MF38VYDWCG0950", { state: "live" });
		const other = run("01M7JT0TFJB7MF38VYDWCG0951", { state: "ended" });
		value(await Runs.insert(host, live, "t"));
		value(await Runs.insert(host, other, "t"));
		hc.held.push(
			// The run's own terminal, its program ended.
			{
				address: "t6",
				name: live.session,
				run: live.id,
				status: { state: "ended" },
			},
			// The other run's name, held by a terminal kabane did not start, and one labelled with
			// another run.
			{ address: "t7", name: other.session, status: { state: "ended" } },
			{
				address: "t8",
				name: other.session,
				run: live.id,
				status: { state: "ended" },
			},
		);
		let stateAtRemove: string | undefined;
		const runtime: Runtime = {
			...hc.runtime,
			remove: async (t) => {
				stateAtRemove = value(await Runs.list(host, project.scopeUri)).find(
					(r) => r.id === live.id,
				)?.state;
				return hc.runtime.remove?.(t) ?? ok(undefined);
			},
		};
		const outcome = await prune(runtime);
		expect(outcome.exitCode).toBe(0);
		expect(stateAtRemove).toBe("ended");
		// Only the run's own terminal is reported, let alone removed.
		expect(outcome.text?.split("\n")[0]).toStartWith(
			`Removed ${live.session} (t6)`,
		);
		expect(outcome.text).not.toMatch(/\(t7\)|\(t8\)/);
		expect(hc.calls.filter((c) => c.startsWith("remove"))).toEqual([
			"remove t6",
		]);
		expect(hc.held.map((t) => [t.address, t.removed ?? false])).toEqual([
			["t6", true],
			["t7", false],
			["t8", false],
		]);
	});
	it("reclaims a run stamped with this device's old hostname, and leaves another device's", async () => {
		const hc = terminals();
		const legacy = run("01M7JT0TFJB7MF38VYDWCG0960", {
			machine: "previous-host.local",
			state: "live",
		});
		const foreign = run("01M7JT0TFJB7MF38VYDWCG0961", {
			machine: "studio",
			state: "live",
		});
		value(await Runs.insert(host, legacy, "t"));
		value(await Runs.insert(host, foreign, "t"));
		hc.held.push({
			address: "t9",
			name: legacy.session,
			run: legacy.id,
			status: { state: "failed", reason: "exit code 7" },
		});
		const machines = async () =>
			Object.fromEntries(
				value(await Runs.list(host, project.scopeUri)).map((r) => [
					r.id,
					[r.machine, r.state],
				]),
			);
		const previewed = await prune(hc.runtime, "--dry-run");
		expect(previewed.text).toStartWith(`Would remove ${legacy.session} (t9)`);
		expect(await machines()).toEqual({
			[legacy.id]: ["previous-host.local", "live"],
			[foreign.id]: ["studio", "live"],
		});
		const applied = await prune(hc.runtime);
		expect(applied.text).toStartWith(`Removed ${legacy.session} (t9)`);
		expect(await machines()).toEqual({
			[legacy.id]: ["test", "failed"],
			[foreign.id]: ["studio", "live"],
		});
	});
	it("reads, sends to and stops only the run's own terminal, by its address, never one that took its name", async () => {
		const hc = terminals();
		const ended = run("01M7JT0TFJB7MF38VYDWCG0970", {
			state: "failed",
			reason: "exit code 65",
		});
		value(await Runs.insert(host, ended, "t"));
		hc.held.push({
			address: "t10",
			name: ended.session,
			run: ended.id,
			status: { state: "failed", reason: "exit code 65" },
		});
		const runs = (...argv: string[]) =>
			runsCommand(host, hc.runtime).run(parseArgs(argv), {
				home,
				store: home,
				cwd: project.root,
				actor: "tester",
				harnessMode: "auto",
				device: "test",
				settings: Settings.port(async () => ok([])),
			});
		// Before prune, the finished screen is the run's to read.
		const before = await runs("read", ended.id);
		expect([before.exitCode, before.text]).toEqual([0, "screen of t10"]);
		expect((await prune(hc.runtime)).exitCode).toBe(0);
		// A terminal kabane did not start takes the name the removed one left.
		hc.held.push({
			address: "t11",
			name: ended.session,
			status: { state: "live" },
		});
		hc.calls.length = 0;
		for (const verb of [["read"], ["stop"], ["send", "hi"], ["attach"]]) {
			const [first, ...rest] = verb;
			const outcome = await runs(first ?? "", ended.id, ...rest);
			expect([verb, outcome.exitCode, outcome.text]).toEqual([
				verb,
				1,
				`Error: Run ${ended.id} has no terminal left in hc: it was removed, by kabane runs prune or by hand, and ${ended.session} now names a terminal kabane did not start for it. The run stays in kabane runs --ended`,
			]);
		}
		expect(hc.calls.filter((c) => c !== "held")).toEqual([]);
		expect(hc.held.at(-1)?.status.state).toBe("live");
	});
	it("ends an idle agent on a done issue, records it ended, then removes its terminal", async () => {
		const hc = terminals();
		const idle = run("01M7JT0TFJB7MF38VYDWCG0980", { state: "idle" });
		value(await Runs.insert(host, idle, "t"));
		hc.held.push({
			address: "t12",
			name: idle.session,
			run: idle.id,
			status: { state: "idle" },
		});
		value(await Planner.updateTask(home, issue.id, { state: "done" }));
		const outcome = await prune(hc.runtime);
		expect(outcome.exitCode).toBe(0);
		expect(outcome.text).toStartWith(
			`Removed ${idle.session} (t12) of run ${idle.id} (research on ${issue.shortId}): ${issue.shortId} is done and its agent is idle.`,
		);
		expect(
			hc.calls.filter((c) => c.startsWith("stop") || c.startsWith("remove")),
		).toEqual(["stop t12", "remove t12"]);
		expect(value(await Runs.list(host, project.scopeUri))[0]?.state).toBe(
			"ended",
		);
	});
});
