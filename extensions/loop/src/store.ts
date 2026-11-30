// Run state and session streams are device-local files, never tracker tables:
//
//   $KABANE_HOME/loops/<runId>/run.json      config, status, runner pid, claims, usage
//   $KABANE_HOME/loops/<runId>/events.jsonl  the trace, and the board's event source
//   $KABANE_HOME/loops/<runId>/questions.jsonl  questions and their resolutions
//   $KABANE_HOME/loops/<runId>/inbox.jsonl   requests to the runner, append-only
//   $KABANE_HOME/loops/<runId>/runner.log    the detached runner's stdout and stderr
//
// One writer per file while a run is live: the runner owns run.json, events.jsonl and questions.jsonl; anyone
// may append to the inbox. `run.json` and the question journal are replaced by rename, so a reader never sees half of it.
// A run whose runner is gone reads as `failed`: a status that says "running" with nobody running
// it is the one lie this store refuses to tell.
import { randomUUID } from "node:crypto";
import {
	appendFileSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { type Result } from "@kabane/core";
import type { ActivityToolDetail } from "@kabane/extension";
import { z } from "zod";
import { Budget } from "./budget";
import { LoopConfig } from "./config";
import { Gates } from "./gates";
import { isAnswerTo } from "./question-body";
import { err, ok, trySync } from "./result";
import { Review } from "./review";
import { Route } from "./route";
import { Stall } from "./stall";
import { Steering } from "./steering";

export namespace RunStore {
	export const STATUSES = [
		"pending",
		"running",
		"completed",
		"stopped",
		"failed",
	] as const;
	export const StatusSchema = z.enum(STATUSES);
	export type Status = z.infer<typeof StatusSchema>;

	const LIVE: ReadonlySet<Status> = new Set(["pending", "running"]);
	export const isLive = (status: Status): boolean => LIVE.has(status);

	export const OUTCOMES = [
		"done",
		"incomplete",
		"error",
		"cancelled",
		"interrupted",
	] as const;

	const ClaimRecordSchema = z.record(z.string(), z.unknown());

	// A claim written before a review session could cover several lenses held its one lens as
	// `lens`, and one written before a recheck could cover several held its one lens as a string
	// `recheck`: resumed, each reads as a group of that one.
	const groupedLens = (claim: unknown): unknown => {
		const parsed = ClaimRecordSchema.safeParse(claim);
		if (!parsed.success) return claim;
		const { lens, ...rest } = parsed.data;
		const lenses =
			typeof lens === "string" && rest.lenses === undefined
				? { lenses: [lens] }
				: {};
		const recheck =
			typeof rest.recheck === "string" ? { recheck: [rest.recheck] } : {};
		return typeof lens === "string" || typeof rest.recheck === "string"
			? { ...rest, ...lenses, ...recheck }
			: claim;
	};

	/**
	 * One subtask claimed by one session, or one group of lenses, the fixer or a lens's recheck run
	 * on the parent. A subtask claimed twice has two claims.
	 */
	const ClaimObject = z.object({
		taskId: z.string(),
		shortId: z.string(),
		harness: z.string(),
		/** The event lane: harness and subtask, numbered from the second attempt on. */
		lane: z.string(),
		/** The loop-owned session id, also named in the issue work log. */
		sessionId: z.string(),
		/** The harness's own ACP session id, once it opened: what a resumed run reopens. */
		acpSessionId: z.string().optional(),
		startedAt: z.string(),
		endedAt: z.string().optional(),
		outcome: z.enum(OUTCOMES).optional(),
		detail: z.string().optional(),
		/** Progress at launch, before the harness could change the work. */
		progress: z.string().optional(),
		/** This fresh session is the one automatic retry of a no-progress session. */
		failureRetry: z.boolean().optional(),
		/** An ended session left no progress; the scheduler owes a fresh attempt unless a fixer exhausted its retry. */
		noProgress: z.boolean().optional(),
		continuations: z.number().int().min(0).default(0),
		/**
		 * The verifier lenses this session reviewed through, one or several, on the parent; absent for
		 * any other session.
		 */
		lenses: z.array(z.string()).min(1).optional(),
		/** The triage session before the lenses, on the parent (`Review`); absent for any other. */
		triage: z.literal(true).optional(),
		/** The fixer session after the lenses, on the parent; absent for any other. */
		fixer: z.literal(true).optional(),
		/** The fixer's: the commit HEAD was at when it started, which its recheck diffs against. */
		head: z.string().optional(),
		/**
		 * The findings the session was given, by id: the fixer's, so a recheck knows which it
		 * closed, and a recheck's, so one interrupted after reopening them still has them to resume.
		 */
		findings: z.array(z.string()).optional(),
		/**
		 * The lenses whose recheck of the fixer's diff this session ran, one or several, on the
		 * parent; absent for any other session.
		 */
		recheck: z.array(z.string()).min(1).optional(),
		/**
		 * A recheck's or a triage's: the working tree's fingerprint as the first of them started. Neither
		 * edits, so a different one once it ends fails it.
		 */
		tree: z.string().optional(),
		/** A subtask's claim's own worktree (`ClaimTrees`), when it worked in one: its top. */
		worktree: z.string().optional(),
		/** The harness's named agent the session ran as (`agent:` tag), once it opened as one. */
		agent: z.string().optional(),
		/** The model the session ran on, by the harness's value, once it opened and when known. */
		model: z.string().optional(),
		/**
		 * Where that model came from: the subtask's `tier:` tag, the run's `model`, the agent's own
		 * pin, or the harness's default.
		 */
		modelSource: z.enum(Route.SOURCES).optional(),
		/** The tier the model was resolved from, the tag's or the run's. */
		tier: z.string().optional(),
	});
	export const ClaimSchema = z.preprocess(groupedLens, ClaimObject);
	export type Claim = z.infer<typeof ClaimObject>;

	/**
	 * A worktree the run's subtask claims work in (`ClaimTrees`): its top, and while a subtask's work
	 * in it has not merged into the run's branch, that subtask and the branch the work is on.
	 */
	export const TreeSchema = z.object({
		dir: z.string(),
		held: z.object({ taskId: z.string(), branch: z.string() }).optional(),
	});
	export type Tree = z.infer<typeof TreeSchema>;

	/** What landing the run's branch did: the run's `land` setting, or `kabane loop land`. */
	export const LandingSchema = z.object({
		at: z.string(),
		/** Whether the branch landed as asked; false says why not in `summary`. */
		ok: z.boolean(),
		/** What happened, in a sentence: on the trace, the parent's comment and `loop status`. */
		summary: z.string(),
		/** The branch's tip before and after its rebase onto the base, when the rebase moved it. */
		rebased: z.object({ from: z.string(), to: z.string() }).optional(),
		/**
		 * The merge commit a `merge` landing left on the base in the project's checkout; absent for
		 * a landing that opened a pull request.
		 */
		merged: z.string().optional(),
		/**
		 * The pull request the run's branch had when a `merge` landing landed it on the base instead:
		 * the run's `pr` until then, which that landing clears.
		 */
		insteadOf: z.string().optional(),
	});
	export type Landing = z.infer<typeof LandingSchema>;

	export const RunSchema = z.object({
		version: z.literal(1),
		id: z.string(),
		parentId: z.string(),
		parentShortId: z.string(),
		/** The parent issue's scope: each session's `kabane mcp --scope`. */
		scopeUri: z.string().optional(),
		/** The directory the loop was started from: the project checkout it works on. */
		projectDir: z.string(),
		/**
		 * The project root around `projectDir`, when the loop was started in a folder inside it:
		 * where the run's lenses are read, as its settings resolved. Absent, `projectDir`.
		 */
		projectRoot: z.string().optional(),
		/** A worktree of `projectDir`'s repository the run works in instead, when one is enabled. */
		worktree: z.string().optional(),
		/**
		 * Where `projectDir` sits in its repository (`git rev-parse --show-prefix`, "" at the
		 * top): the run works in the same folder of the worktree, not at its top.
		 */
		worktreePrefix: z.string().optional(),
		/**
		 * The parent's earlier run whose worktree this run went on in, and the branch checked out
		 * there, which was not merged into the project's HEAD when this run started. Absent for a
		 * worktree made for this run.
		 */
		worktreeReused: z
			.object({ runId: z.string(), branch: z.string() })
			.optional(),
		/** The branch the run made its worktree on; absent for a worktree it went on in. */
		branch: z.string().optional(),
		/**
		 * The project's branch and commit the run's worktree was made from, or for a worktree it
		 * went on in, the base of the run that made it: what landing the run rebases onto and opens
		 * its pull request against. No branch when the project's HEAD was detached.
		 */
		base: z
			.object({ branch: z.string().optional(), sha: z.string() })
			.optional(),
		config: LoopConfig.RunSchema,
		status: StatusSchema,
		exit: z
			.object({ reason: z.string(), detail: z.string().optional() })
			.optional(),
		/** The runner process; written by the runner itself when it boots. */
		pid: z.number().int().positive().optional(),
		/**
		 * When the runner process started (`processStart`), written beside its pid: a pid alone may
		 * name a later process after the runner died. Absent in a run.json written before it existed.
		 */
		pidStart: z.string().optional(),
		createdAt: z.string(),
		startedAt: z.string().optional(),
		endedAt: z.string().optional(),
		claims: z.array(ClaimSchema).default([]),
		usage: Budget.MeterSchema.default({}),
		continuationsUsed: z.number().int().min(0).default(0),
		stall: Stall.StateSchema.optional(),
		/** Inbox lines already handled. */
		inboxRead: z.number().int().min(0).default(0),
		/** What the human said about claiming: paused, skipped, next. */
		steering: Steering.StateSchema.prefault({}),
		/** Every pass over the gates, oldest first; the last says whether they are green. */
		gateRuns: z.array(Gates.RunSchema).default([]),
		/**
		 * The passes over the gates under way, by what each is for (a subtask's short id, or the
		 * parent's for the run's own): what the header shows running. A pass's is written as it
		 * starts and dropped as it ends; a runner that boots drops what a dead one left.
		 */
		gating: z.array(z.string()).optional(),
		/**
		 * The worktrees its subtask claims work in, with `isolation: worktree`, oldest first; absent
		 * until it has one.
		 */
		trees: z.array(TreeSchema).optional(),
		/**
		 * Which lenses review the run, grouped into sessions at a tier each, and which are skipped, each
		 * with its reason (`Review`): once triage has decided, or once the run has fallen back to every
		 * lens on its own. Absent while the run has not reached its review, and in a run that does not
		 * triage.
		 */
		review: Review.PlanSchema.optional(),
		/**
		 * The change's size and its reasons (`Review.size`), measured once the gates are green and
		 * before triage: what review the run allowed itself. Absent before the review, with
		 * `loop.review.mode all` or one lens, and when the diff could not be read.
		 */
		reviewSize: Review.SizedSchema.optional(),
		/** The last landing of the run's branch, when it was landed. */
		landing: LandingSchema.optional(),
		/**
		 * A landing under way: the tip the run's branch was at before it rebased. Written before the
		 * rebase and dropped once the landing is recorded, so a runner that died meanwhile leaves it
		 * for the next to put the branch back with (`Land.recover`).
		 */
		landingFrom: z.string().optional(),
		/** The pull request the run's branch has, once a landing opened it or found it open. */
		pr: z.string().optional(),
		/**
		 * The commit the run's branch is at on the remote, as a landing last pushed it: what the
		 * next push expects to find there, and refuses to overwrite anything else. Absent, the
		 * branch must not be on the remote yet.
		 */
		pushed: z.string().optional(),
		/** When the human closed the run's board tab: the board stops listing it. */
		dismissedAt: z.string().optional(),
	});
	export type Run = z.infer<typeof RunSchema>;

	export const newSessionId = (): string => randomUUID();

	/** Present retryable reviews as pending to the review scheduler, keeping the actual error in run.json. */
	export const reviewClaims = (claims: readonly Claim[]): Claim[] =>
		claims.map((claim) =>
			claim.noProgress && claim.outcome === "error"
				? { ...claim, outcome: "interrupted" }
				: claim,
		);

	/** A triage, a lens, the fixer or a recheck: a session that holds the parent without taking it. */
	export const reviews = (claim: Claim): boolean =>
		claim.triage === true ||
		claim.lenses !== undefined ||
		claim.fixer === true ||
		claim.recheck !== undefined;

	/** The claims that took the run's target itself, as the work of a single-issue run. */
	export const onTarget = (run: Run): Claim[] =>
		run.claims.filter((c) => c.taskId === run.parentId && !reviews(c));

	/**
	 * The branch the run's worktree is on as the run left it: the one it made, the one of the
	 * worktree it went on in, or for a run written before runs recorded it, the one named after it.
	 */
	export const branchOf = (run: Run): string =>
		run.worktreeReused?.branch ?? run.branch ?? `kabane-loop/${run.id}`;

	/**
	 * The exit of a runner that stopped at boot on a landing an earlier runner died in and it
	 * could not undo: the run waits, its worktree untouched, until the human fixes the worktree and
	 * restarts it.
	 */
	export const LANDING_UNRECOVERED = "landing-unrecovered";

	/** A live run whose next claim waits for the human to resume it. */
	export const SESSION_FAILURE_PAUSE = "paused: session-failure";

	/**
	 * Whether a runner left the run for a restart to take up: it died under it, or stopped at boot
	 * on a landing it could not undo. Its claims and worktree are still the run's.
	 */
	export const restartable = (run: Run): boolean =>
		run.exit?.reason === "runner-died" ||
		run.exit?.reason === LANDING_UNRECOVERED;

	/**
	 * The checkpoints on the run's branch, oldest first: each committed in the run's worktree, or
	 * for a subtask that worked in its own, the commit its green pass moved the run's branch to.
	 */
	export const checkpoints = (run: Run): string[] =>
		run.gateRuns.flatMap((g) => {
			const sha = g.branch === undefined ? g.checkpoint : g.merged;
			return sha ? [sha] : [];
		});

	/** Where the run's project keeps its lenses: the project root around `projectDir`. */
	export const projectRoot = (run: Run): string =>
		run.projectRoot ?? run.projectDir;

	/**
	 * Where the run's sessions and gates work: the project's folder in the run's worktree when it
	 * has one, else the project.
	 */
	export const sessionDir = (run: Run): string =>
		run.worktree === undefined ? run.projectDir : projectIn(run, run.worktree);

	/**
	 * Whether the run's subtask claims each work in a worktree of their own: `isolation: worktree`
	 * in a run that has a worktree to cut theirs from.
	 */
	export const isolated = (run: Run): boolean =>
		run.config.isolation === "worktree" && run.worktree !== undefined;

	/** Sessions the run has running at once (`LoopConfig.concurrency`). */
	export const concurrency = (run: Run): number =>
		LoopConfig.concurrency(run.config, isolated(run));

	/** Where a worktree's sessions and gates work: the project's folder in it. */
	export const projectIn = (run: Run, worktree: string): string =>
		join(worktree, run.worktreePrefix ?? "");

	/** Where `claim`'s session and gates worked: its own worktree's project folder, else the run's. */
	export const claimDir = (run: Run, claim: Pick<Claim, "worktree">): string =>
		claim.worktree === undefined
			? sessionDir(run)
			: projectIn(run, claim.worktree);

	// The board's `ActivityToolDetail`, as a line of events.jsonl carries it. `satisfies` refuses a
	// field the two type differently; a field only one of them has still compiles, since every
	// field is optional, so one the board adds is added here by hand.
	const ToolDetailSchema = z.object({
		kind: z.string().optional(),
		input: z.string().optional(),
		output: z.string().optional(),
		diffs: z
			.array(
				z.object({
					path: z.string(),
					oldText: z.string().optional(),
					newText: z.string(),
				}),
			)
			.readonly()
			.optional(),
	}) satisfies z.ZodType<ActivityToolDetail>;

	export const EventSchema = z.object({
		seq: z.number().int().positive(),
		at: z.string(),
		type: z.string(),
		summary: z.string(),
		lane: z.string().optional(),
		/** The loop session id, for an event that came from one. */
		session: z.string().optional(),
		task: z.string().optional(),
		/** Machine-readable fields behind the summary, for an event that has some. */
		data: z.record(z.string(), z.union([z.string(), z.number()])).optional(),
		/** The harness's tool call id: a call and its end share it. */
		callId: z.string().optional(),
		/** The tool call as known when the event was written, capped (`ToolCalls.detail`). */
		detail: ToolDetailSchema.optional(),
	});
	export type Event = z.infer<typeof EventSchema>;
	export type EventDraft = Omit<Event, "seq" | "at">;

	// The runner reads every kind but `answered`, which the permission relay reads for itself.
	export const InboxEntrySchema = z.discriminatedUnion("kind", [
		z.object({ kind: z.literal("stop"), at: z.string() }),
		...Steering.DirectiveSchemas,
		// Text for one session: into its running turn, or its next prompt (`Dispatch.inject`).
		z.object({
			kind: z.literal("inject"),
			at: z.string(),
			/** The loop session the text is for, and the lane it was aimed at on the board. */
			session: z.string(),
			lane: z.string(),
			text: z.string(),
		}),
		// Who answered one of the run's questions, noted by the answering surface. The answer
		// itself is the answer text; the runner records it in questions.jsonl.
		z.object({
			kind: z.literal("answered"),
			questionId: z.string(),
			answer: z.string().trim().min(1).optional(),
			by: z.string(),
			at: z.string(),
		}),
		// `kabane loop rollback` reset the worktree of a live run; the runner puts it on the trace,
		// which only it writes while the run is live.
		z.object({
			kind: z.literal("rolled_back"),
			sha: z.string(),
			by: z.string(),
			at: z.string(),
		}),
	]);
	export type InboxEntry = z.infer<typeof InboxEntrySchema>;

	// A run id names a directory, so it can never climb out of `loops/`.
	const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

	export const loopsDir = (home: string): string => join(home, "loops");

	const dirOf = (home: string, runId: string): Result<string> =>
		RUN_ID.test(runId)
			? ok(join(loopsDir(home), runId))
			: err(new Error(`Invalid run id: ${JSON.stringify(runId)}`));

	export const paths = (home: string, runId: string) => {
		const dir = join(loopsDir(home), runId);
		return {
			dir,
			run: join(dir, "run.json"),
			events: join(dir, "events.jsonl"),
			inbox: join(dir, "inbox.jsonl"),
			questions: join(dir, "questions.jsonl"),
			log: join(dir, "runner.log"),
		};
	};

	/** A short id plus a time suffix: readable in a listing, unique per device. */
	export const newRunId = (parentShortId: string, now: Date): string =>
		`${parentShortId.replace(/[^A-Za-z0-9-]/g, "")}-${now.getTime().toString(36)}`;

	export const create = (home: string, run: Run): Result<Run> => {
		const dir = dirOf(home, run.id);
		if (!dir.ok) return dir;
		if (existsSync(dir.value))
			return err(new Error(`Run ${run.id} already exists`));
		const made = trySync(() => mkdirSync(dir.value, { recursive: true }));
		if (!made.ok) return made;
		return write(home, run);
	};

	export const write = (home: string, run: Run): Result<Run> => {
		const dir = dirOf(home, run.id);
		if (!dir.ok) return dir;
		const file = paths(home, run.id).run;
		const tmp = `${file}.${process.pid}.tmp`;
		const written = trySync(() => {
			writeFileSync(tmp, `${JSON.stringify(run, null, 2)}\n`);
			renameSync(tmp, file);
		});
		return written.ok ? ok(run) : written;
	};

	/** The run as written, with no liveness judgement. */
	export const readRaw = (home: string, runId: string): Result<Run> => {
		const dir = dirOf(home, runId);
		if (!dir.ok) return dir;
		const file = paths(home, runId).run;
		if (!existsSync(file)) return err(new Error(`No loop run ${runId}`));
		const text = trySync(() => readFileSync(file, "utf8"));
		if (!text.ok) return text;
		const json = trySync((): unknown => JSON.parse(text.value));
		if (!json.ok) return err(new Error(`${file}: ${json.error.message}`));
		const parsed = RunSchema.safeParse(json.value);
		return parsed.success
			? ok(parsed.data)
			: err(new Error(`${file}: ${parsed.error.message}`));
	};

	/** Whether a process with this pid exists. EPERM means it does, owned by someone else. */
	const pidAlive = (pid: number): boolean => {
		const probed = trySync(() => process.kill(pid, 0));
		if (probed.ok) return true;
		return "code" in probed.error && probed.error.code === "EPERM";
	};

	const LINUX_STARTTIME = 19; // field 22 of /proc/<pid>/stat, counted after the `(comm)` field

	// Linux: clock ticks after boot, which no wall-clock step moves, qualified by the boot.
	const procStart = (pid: number): Result<string | undefined> => {
		if (!existsSync(`/proc/${pid}`)) return ok(undefined);
		const read = trySync(() => ({
			boot: readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim(),
			stat: readFileSync(`/proc/${pid}/stat`, "utf8"),
		}));
		if (!read.ok) return read;
		const ticks = read.value.stat
			.slice(read.value.stat.lastIndexOf(")") + 2)
			.split(" ")[LINUX_STARTTIME];
		return ticks
			? ok(`${read.value.boot}:${ticks}`)
			: err(new Error(`/proc/${pid}/stat has no start time`));
	};

	// Elsewhere: `ps`, pinned to one locale and zone so every reader prints the same text.
	const psStart = (pid: number): Result<string | undefined> => {
		const ps = trySync(() =>
			Bun.spawnSync(["ps", "-o", "lstart=", "-p", String(pid)], {
				env: { ...process.env, LC_ALL: "C", TZ: "UTC" },
				stderr: "ignore",
			}),
		);
		if (!ps.ok) return ps;
		const start = ps.value.stdout.toString().trim();
		if (start !== "") return ok(start);
		// `ps` exits 1 for a pid it does not list; anything else is `ps` failing.
		return ps.value.exitCode === 1
			? ok(undefined)
			: err(new Error(`ps exited ${ps.value.exitCode} for pid ${pid}`));
	};

	/**
	 * When process `pid` started, as an opaque marker that only compares for equality: undefined
	 * when no such process exists, an error when it cannot be told.
	 */
	export const processStart = (pid: number): Result<string | undefined> =>
		process.platform === "linux" ? procStart(pid) : psStart(pid);

	/**
	 * Whether the runner that recorded `pid` and `start` is still that process. A start that
	 * cannot be read, or was never recorded, leaves the pid alone to answer: never calling a
	 * live runner dead matters more, since a run read as dead may be resumed by a second runner.
	 */
	export const runnerAlive = (pid: number, start?: string): boolean => {
		if (!pidAlive(pid)) return false;
		if (start === undefined) return true;
		const now = processStart(pid);
		return !now.ok || now.value === start;
	};

	/**
	 * What the run is, as opposed to what it last said: a live status whose runner is gone, its
	 * pid exited or now another process's, is `failed`. A pending run with no pid yet is left
	 * pending; its runner may still be booting.
	 */
	export const effective = (
		run: Run,
		alive: (pid: number, start?: string) => boolean = runnerAlive,
	): Run =>
		isLive(run.status) && run.pid !== undefined && !alive(run.pid, run.pidStart)
			? {
					...run,
					status: "failed",
					exit: {
						reason: "runner-died",
						detail: `runner pid ${run.pid} exited without finishing the run`,
					},
				}
			: run;

	export const read = (
		home: string,
		runId: string,
		alive: (pid: number, start?: string) => boolean = runnerAlive,
	): Result<Run> => {
		const raw = readRaw(home, runId);
		return raw.ok ? ok(effective(raw.value, alive)) : raw;
	};

	/**
	 * Record that the human closed the run's tab. Only a run that is over: the runner owns
	 * run.json while it is live, and a live run has a tab for a reason. A run whose runner died
	 * is over, and its runner is not there to race the write.
	 */
	export const dismiss = (
		home: string,
		runId: string,
		now: Date,
		alive: (pid: number, start?: string) => boolean = runnerAlive,
	): Result<Run> => {
		const raw = readRaw(home, runId);
		if (!raw.ok) return raw;
		if (isLive(effective(raw.value, alive).status))
			return err(new Error(`Run ${runId} is still running; stop it first`));
		if (raw.value.dismissedAt) return raw;
		return write(home, { ...raw.value, dismissedAt: now.toISOString() });
	};

	/** Every run on this device, newest first. A run that cannot be read is skipped. */
	export const list = (home: string): Result<Run[]> => {
		const dir = loopsDir(home);
		if (!existsSync(dir)) return ok([]);
		const names = trySync(() => readdirSync(dir));
		if (!names.ok) return names;
		const runs = names.value.flatMap((name) => {
			const run = read(home, name);
			return run.ok ? [run.value] : [];
		});
		return ok(runs.sort((a, b) => b.createdAt.localeCompare(a.createdAt)));
	};

	const readText = (file: string): Result<string> =>
		existsSync(file) ? trySync(() => readFileSync(file, "utf8")) : ok("");

	const nonBlank = (text: string): string[] =>
		text.split("\n").filter((line) => line.trim() !== "");

	// The lines a writer has finished: a tail with no newline yet is an append still in progress,
	// left for the next read rather than taken for a broken line and skipped for good.
	const lines = (file: string): Result<string[]> => {
		const text = readText(file);
		if (!text.ok) return text;
		return ok(nonBlank(text.value.slice(0, text.value.lastIndexOf("\n") + 1)));
	};

	const parseLine = <T>(schema: z.ZodType<T>, line: string): T | undefined => {
		const json = trySync((): unknown => JSON.parse(line));
		if (!json.ok) return undefined;
		const parsed = schema.safeParse(json.value);
		return parsed.success ? parsed.data : undefined;
	};

	export type EventLog = {
		append: (event: EventDraft) => Result<Event>;
	};

	/**
	 * The runner's appender. Numbering resumes after whatever the file already holds. A last line
	 * with no newline is what a runner that died mid-append left: the first append ends it first,
	 * so the new event starts a line of its own rather than being glued onto the torn one.
	 */
	export const eventLog = (
		home: string,
		runId: string,
		now: () => Date = () => new Date(),
	): Result<EventLog> => {
		const file = paths(home, runId).events;
		const existing = readText(file);
		if (!existing.ok) return existing;
		let seq = nonBlank(existing.value).length;
		let torn = existing.value !== "" && !existing.value.endsWith("\n");
		return ok({
			append: (draft) => {
				const event: Event = {
					...draft,
					seq: seq + 1,
					at: now().toISOString(),
				};
				const appended = trySync(() =>
					appendFileSync(file, `${torn ? "\n" : ""}${JSON.stringify(event)}\n`),
				);
				if (!appended.ok) return appended;
				torn = false;
				seq += 1;
				return ok(event);
			},
		});
	};

	/** Events after `afterSeq`. A line that does not parse is skipped. */
	export const readEvents = (
		home: string,
		runId: string,
		afterSeq = 0,
	): Result<Event[]> => {
		const dir = dirOf(home, runId);
		if (!dir.ok) return dir;
		const all = lines(paths(home, runId).events);
		if (!all.ok) return all;
		return ok(
			all.value.flatMap((line) => {
				const event = parseLine(EventSchema, line);
				return event && event.seq > afterSeq ? [event] : [];
			}),
		);
	};

	const QuestionEntrySchema = z.object({
		id: z.string(),
		sessionId: z.string(),
		type: z.enum(["question", "answer", "decision", "withdrawn"]),
		body: z.string(),
		context: z.string().optional(),
		createdAt: z.string(),
		by: z.string().optional(),
	});
	export type QuestionEntry = z.infer<typeof QuestionEntrySchema>;

	/** Runner-owned question journal. Missing on runs written before loop-owned sessions. */
	export const questionEntries = (
		home: string,
		runId: string,
	): Result<QuestionEntry[]> => {
		const dir = dirOf(home, runId);
		if (!dir.ok) return dir;
		const all = readText(paths(home, runId).questions);
		if (!all.ok) return all;
		const entries: QuestionEntry[] = [];
		const rows = all.value.split("\n");
		for (const [index, line] of rows.entries()) {
			if (!line.trim()) continue;
			const entry = parseLine(QuestionEntrySchema, line);
			if (!entry && index === rows.length - 1) continue;
			if (!entry)
				return err(new Error(`Invalid question journal in run ${runId}`));
			entries.push(entry);
		}
		return ok(entries);
	};

	export const recordQuestion = (
		home: string,
		runId: string,
		draft: Omit<QuestionEntry, "id" | "createdAt">,
	): Result<QuestionEntry> => {
		const dir = dirOf(home, runId);
		if (!dir.ok) return dir;
		const existing = questionEntries(home, runId);
		if (!existing.ok) return existing;
		const entry = {
			...draft,
			id: randomUUID(),
			createdAt: new Date().toISOString(),
		};
		// Atomic replacement keeps readers on a complete journal; a torn final line is discarded.
		const file = paths(home, runId).questions;
		const written = trySync(() => {
			const tmp = `${file}.${process.pid}.tmp`;
			writeFileSync(
				tmp,
				[...existing.value, entry]
					.map((row) => JSON.stringify(row))
					.join("\n") + "\n",
			);
			renameSync(tmp, file);
		});
		return written.ok ? ok(entry) : written;
	};

	/** Open questions on active claims; inbox submissions leave the human queue immediately. */
	export const pendingQuestions = (
		home: string,
		run: Run,
		stranded = false,
	): Result<{ question: QuestionEntry; claim: Claim }[]> => {
		const entries = questionEntries(home, run.id);
		if (!entries.ok) return entries;
		const inbox = readInbox(home, run.id, 0);
		if (!inbox.ok) return inbox;
		return ok(
			entries.value.flatMap((question) => {
				const claim = run.claims.find(
					(c) => c.sessionId === question.sessionId && c.endedAt === undefined,
				);
				const submitted =
					!stranded &&
					inbox.value.entries.some(
						(e) =>
							e.kind === "answered" &&
							e.questionId === question.id &&
							e.answer !== undefined,
					);
				return claim &&
					(stranded || isLive(run.status)) &&
					!submitted &&
					question.type === "question" &&
					!entries.value.some((a) => isAnswerTo(a.context, question.id))
					? [{ question, claim }]
					: [];
			}),
		);
	};

	export const appendInbox = (
		home: string,
		runId: string,
		entry: InboxEntry,
	): Result<void> => {
		const dir = dirOf(home, runId);
		if (!dir.ok) return dir;
		return trySync(() =>
			appendFileSync(paths(home, runId).inbox, `${JSON.stringify(entry)}\n`),
		);
	};

	/**
	 * Inbox lines from `from` on, and the cursor to persist once they are handled. A line no
	 * schema accepts is returned in `invalid` rather than dropped, so the runner can say so.
	 */
	export const readInbox = (
		home: string,
		runId: string,
		from: number,
	): Result<{ entries: InboxEntry[]; invalid: string[]; next: number }> => {
		const dir = dirOf(home, runId);
		if (!dir.ok) return dir;
		const all = lines(paths(home, runId).inbox);
		if (!all.ok) return all;
		const entries: InboxEntry[] = [];
		const invalid: string[] = [];
		for (const line of all.value.slice(from)) {
			const entry = parseLine(InboxEntrySchema, line);
			if (entry) entries.push(entry);
			else invalid.push(line);
		}
		return ok({ entries, invalid, next: all.value.length });
	};
}
