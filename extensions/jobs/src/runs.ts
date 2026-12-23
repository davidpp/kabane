// Where a run's row lives: the extension's own replicated table (JCAB-444:1). It ships with the
// extension and is absent when it is disabled; a device without it, the hub included, parks its
// ops. Nothing outside this file knows the table, so moving the row elsewhere changes this file.
import type { Db, Host, KabaneModule, Result } from "@kabane/extension";
import { actorScheme } from "./actor-scheme";
import type { JobsHost } from "./jobs-host";
import { err, ok, trySync } from "./result";
import type { Runtime } from "./runtime";

export namespace Runs {
	/**
	 * What a run is doing, as its program reported it to its runtime; kabane never decides that it
	 * succeeded. `live` is a program still there that has reported nothing.
	 */
	export const STATES = [
		"live",
		"running",
		"waiting",
		"idle",
		"error",
		"failed",
		"ended",
	] as const;
	export type State = (typeof STATES)[number];
	export type Status = { state: State; reason?: string };
	export const finished = (state: State): boolean =>
		state === "ended" || state === "failed";
	export const describe = ({ state, reason }: Status): string =>
		reason ? `${state} (${reason})` : state;

	export type Run = Status & {
		id: string;
		recipe: { name: string; hash: string };
		/** What the run works on, when the recipe has a target: `issue` or `job`. */
		target?: { kind: string; id: string };
		/** The scope's URI. */
		scope: string;
		/** The folder the run started in, relative to the scope root ("" at the root). */
		dir: string;
		machine: string;
		cwd: string;
		/** The runtime's name, such as `hc`. */
		runtime: string;
		/** The runtime's own handle for what it started, which only that runtime reads. */
		session: string;
		inputs: Record<string, unknown>;
		/** The command the run started, the prompt left out; absent on a run recorded before it was kept. */
		harness?: string[];
		startedAt: string;
		endedAt?: string;
	};

	const TABLE = "jobs_runs";
	const PENDING = "jobs_terminals";

	/** What the store reads and writes with. */
	type Store = Pick<Host, "store" | "z">;
	/** And the device a run of this one is stamped with. */
	type Local = Store & Pick<JobsHost, "device">;

	export const module = (): KabaneModule => ({
		name: "jobs-runs",
		migrations: [
			{
				name: "create-jobs-runs",
				up: (db) =>
					db.run(
						`CREATE TABLE IF NOT EXISTS ${TABLE} (
						   id TEXT PRIMARY KEY,
						   recipe TEXT NOT NULL,
						   recipe_hash TEXT NOT NULL,
						   target_kind TEXT,
						   target_id TEXT,
						   scope_uri TEXT NOT NULL,
						   dir TEXT NOT NULL,
						   machine TEXT NOT NULL,
						   cwd TEXT NOT NULL,
						   runtime TEXT NOT NULL,
						   session TEXT NOT NULL,
						   inputs TEXT NOT NULL,
						   state TEXT NOT NULL,
						   started_at TEXT NOT NULL,
						   ended_at TEXT,
						   updated_at TEXT NOT NULL,
						   updated_by TEXT,
						   version INTEGER NOT NULL DEFAULT 1,
						   visibility TEXT NOT NULL DEFAULT 'shared'
						 )`,
					),
			},
			{
				name: "add-jobs-runs-harness",
				up: (db) => db.run(`ALTER TABLE ${TABLE} ADD COLUMN harness TEXT`),
			},
			actorScheme(TABLE),
			{
				name: "add-jobs-run-reason",
				up: (db) => db.run(`ALTER TABLE ${TABLE} ADD COLUMN reason TEXT`),
			},
			{
				name: "track-local-job-terminals",
				up: (db) => {
					// Machine-local, never backfilled: a manual run can have the very same job target.
					db.run(
						`CREATE TABLE ${PENDING} (run_id TEXT PRIMARY KEY, address TEXT NOT NULL)`,
					);
					db.run(
						`CREATE INDEX jobs_run_target ON ${TABLE} (target_kind, target_id, started_at DESC, id DESC)`,
					);
				},
			},
		],
		// A run names its issue without owning it: deleting the issue keeps its runs.
		syncTables: [
			{
				table: TABLE,
				family: "row-lww",
				clock: "updated_at",
				childOfTasks: false,
			},
		],
	});

	/** A stored row, which may have come from another device's ops: checked, never cast. */
	const rowSchema = (z: Host["z"]) =>
		z.object({
			id: z.string(),
			recipe: z.string(),
			recipe_hash: z.string(),
			target_kind: z.string().nullable(),
			target_id: z.string().nullable(),
			scope_uri: z.string(),
			dir: z.string(),
			machine: z.string(),
			cwd: z.string(),
			runtime: z.string(),
			session: z.string(),
			inputs: z.string(),
			harness: z.string().nullable(),
			state: z.enum(STATES),
			reason: z.string().nullable(),
			started_at: z.string(),
			ended_at: z.string().nullable(),
		});

	const fromRow = (z: Host["z"], raw: unknown): Result<Run> => {
		const row = rowSchema(z).safeParse(raw);
		if (!row.success)
			return err(
				new Error(`${TABLE}: a row kabane cannot read: ${row.error.message}`),
			);
		const { data } = row;
		if ((data.target_kind === null) !== (data.target_id === null))
			return err(
				new Error(
					`${TABLE}: run ${data.id} has a target_kind or a target_id without the other`,
				),
			);
		const json = trySync((): unknown => JSON.parse(data.inputs));
		const inputs = json.ok
			? z.record(z.string(), z.unknown()).safeParse(json.value)
			: undefined;
		if (!inputs?.success)
			return err(
				new Error(
					`${TABLE}: run ${data.id} has inputs that are not a JSON object`,
				),
			);
		const command = trySync((): unknown =>
			data.harness === null ? null : JSON.parse(data.harness),
		);
		const harness = command.ok
			? z.array(z.string()).nullable().safeParse(command.value)
			: undefined;
		if (!harness?.success)
			return err(
				new Error(
					`${TABLE}: run ${data.id} has a harness that is not a list of words`,
				),
			);
		return ok({
			id: data.id,
			recipe: { name: data.recipe, hash: data.recipe_hash },
			...(data.target_kind === null || data.target_id === null
				? {}
				: { target: { kind: data.target_kind, id: data.target_id } }),
			scope: data.scope_uri,
			dir: data.dir,
			machine: data.machine,
			cwd: data.cwd,
			runtime: data.runtime,
			session: data.session,
			inputs: inputs.data,
			...(harness.data === null ? {} : { harness: harness.data }),
			state: data.state,
			...(data.reason === null ? {} : { reason: data.reason }),
			startedAt: data.started_at,
			...(data.ended_at === null ? {} : { endedAt: data.ended_at }),
		});
	};

	const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

	/** A ULID: 48 bits of milliseconds, then 80 random bits, in Crockford base32. */
	export const newId = (now = Date.now()): string => {
		let time = "";
		for (let left = now, i = 0; i < 10; i++, left = Math.floor(left / 32))
			time = CROCKFORD[left % 32] + time;
		const random = crypto.getRandomValues(new Uint8Array(16));
		let tail = "";
		for (const byte of random) tail += CROCKFORD[byte % 32];
		return time + tail;
	};

	export const insert = (
		host: Store,
		run: Run,
		actor: string,
	): Promise<Result<Run>> =>
		host.store.write((tx) => {
			tx.db.run(
				`INSERT INTO ${TABLE} (id, recipe, recipe_hash, target_kind, target_id, scope_uri, dir,
				   machine, cwd, runtime, session, inputs, harness, state, reason, started_at, ended_at,
				   updated_at, updated_by)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				[
					run.id,
					run.recipe.name,
					run.recipe.hash,
					run.target?.kind ?? null,
					run.target?.id ?? null,
					run.scope,
					run.dir,
					run.machine,
					run.cwd,
					run.runtime,
					run.session,
					JSON.stringify(run.inputs),
					run.harness === undefined ? null : JSON.stringify(run.harness),
					run.state,
					run.reason ?? null,
					run.startedAt,
					run.endedAt ?? null,
					new Date().toISOString(),
					actor,
				],
			);
			const captured = tx.afterWrite(TABLE, "insert", run.id);
			return captured.ok ? ok(run) : captured;
		});

	/** The session of a run recorded before its runtime started it. */
	export const STARTING = "";

	/** The handle the runtime returned for a run recorded as `STARTING`. */
	export const setSession = (
		host: Store,
		id: string,
		session: string,
		actor: string,
		jobAddress?: string,
	): Promise<Result<void>> =>
		host.store.write((tx) => {
			if (jobAddress !== undefined)
				tx.db.run(`INSERT INTO ${PENDING} (run_id,address) VALUES (?,?)`, [
					id,
					jobAddress,
				]);
			tx.db.run(
				`UPDATE ${TABLE} SET session = ?, updated_at = ?, updated_by = ?,
				   version = version + 1 WHERE id = ?`,
				[session, new Date().toISOString(), actor, id],
			);
			return tx.afterWrite(TABLE, "update", id);
		});

	export const release = (host: Store, id: string): Promise<Result<void>> =>
		host.store.write((tx) => {
			tx.db.run(`DELETE FROM ${PENDING} WHERE run_id = ?`, [id]);
			return ok(undefined);
		});

	/** A run's new state and reason. A finished process gets an end timestamp. */
	export const setState = (
		host: Store,
		id: string,
		state: State,
		actor: string,
		reason?: string,
	): Promise<Result<void>> =>
		host.store.write((tx) => {
			const now = new Date().toISOString();
			tx.db.run(
				`UPDATE ${TABLE} SET state = ?, reason = ?, ended_at = ?, updated_at = ?, updated_by = ?,
				   version = version + 1 WHERE id = ?`,
				[state, reason ?? null, finished(state) ? now : null, now, actor, id],
			);
			return tx.afterWrite(TABLE, "update", id);
		});

	/** The device a run recorded before JCAB-127 moves to: it was stamped with the OS hostname. */
	const setMachine = (
		host: Store,
		id: string,
		machine: string,
		actor: string,
	): Promise<Result<void>> =>
		host.store.write((tx) => {
			tx.db.run(
				`UPDATE ${TABLE} SET machine = ?, updated_at = ?, updated_by = ?,
				   version = version + 1 WHERE id = ?`,
				[machine, new Date().toISOString(), actor, id],
			);
			return tx.afterWrite(TABLE, "update", id);
		});

	/**
	 * Each unfinished run of this device, with the state its runtime reports now. A run whose
	 * start has not recorded its session yet stays as recorded: one whose start was interrupted
	 * stays `live` with no terminal.
	 *
	 * A run stamped with another machine is this device's when the runtime here still has its
	 * session: a run recorded with the OS hostname, which the network renames. It is restamped
	 * with the device id, a recorded write that replicates. A session the runtime does not have,
	 * or cannot read, leaves the run another device's.
	 */
	export const reconcile = async (
		host: Local,
		runtime: Runtime,
		runs: Run[],
		actor: string,
	): Promise<Result<Run[]>> => {
		const current: Run[] = [];
		for (const recorded of runs) {
			if (
				finished(recorded.state) ||
				recorded.runtime !== runtime.name ||
				recorded.session === STARTING
			) {
				current.push(recorded);
				continue;
			}
			const foreign = recorded.machine !== host.device;
			const seen = await runtime.get(recorded.session);
			if (foreign && (!seen.ok || finished(seen.value.state))) {
				current.push(recorded);
				continue;
			}
			if (!seen.ok) return seen;
			if (foreign) {
				const moved = await setMachine(host, recorded.id, host.device, actor);
				if (!moved.ok) return moved;
			}
			const run = { ...recorded, machine: host.device };
			const updated = await observe(host, run, seen.value, actor);
			if (!updated.ok) return updated;
			current.push(updated.value);
		}
		return ok(current);
	};

	/** A failure is final even if the terminal has since disappeared. */
	export const observe = async (
		host: Store,
		run: Run,
		status: Status,
		actor: string,
	): Promise<Result<Run>> => {
		if (
			run.state === "failed" ||
			(status.state === run.state && status.reason === run.reason)
		)
			return ok(run);
		const written = await setState(
			host,
			run.id,
			status.state,
			actor,
			status.reason,
		);
		if (!written.ok) return written;
		return ok({
			...run,
			state: status.state,
			reason: status.reason,
			...(finished(status.state) ? { endedAt: new Date().toISOString() } : {}),
		});
	};

	export type JobRun = { run: Run; address?: string };

	/** Only the newest local run needs attention. Older ones matter while active or awaiting removal. */
	export const forTick = (
		host: Local,
		scope: string,
		job: string,
	): Promise<Result<JobRun[]>> =>
		host.store.read((db) => {
			const where =
				"target_kind = 'job' AND target_id = ? AND scope_uri = ? AND machine = ?";
			const order = "ORDER BY started_at DESC, id DESC";
			const params = [job, scope, host.device];
			const rows = db
				.query(`SELECT r.*, p.address FROM ${TABLE} r LEFT JOIN ${PENDING} p ON p.run_id = r.id
				WHERE ${where} AND (state NOT IN ('ended','failed') OR p.address IS NOT NULL
				  OR id = (SELECT id FROM ${TABLE} WHERE ${where} ${order} LIMIT 1))
				${order}`)
				.all(...params, ...params);
			const result: JobRun[] = [];
			for (const row of rows) {
				const run = fromRow(host.z, row);
				if (!run.ok) return run;
				const parsed = host.z
					.object({ address: host.z.string().nullable() })
					.safeParse(row);
				if (!parsed.success) return err(new Error(parsed.error.message));
				result.push({
					run: run.value,
					address: parsed.data.address ?? undefined,
				});
			}
			return ok(result);
		});

	/**
	 * Stops the run's session in its runtime, at `terminal` when the caller found its address;
	 * resolves to the state the runtime reports after.
	 */
	export const stop = async (
		host: Local,
		runtime: Runtime,
		run: Run,
		actor: string,
		terminal = run.session,
	): Promise<Result<State>> => {
		const stopped = await runtime.stop(terminal);
		if (!stopped.ok) return stopped;
		const now = await reconcile(host, runtime, [run], actor);
		return now.ok ? ok(now.value[0]?.state ?? run.state) : now;
	};

	/** What a run works on, as `prune` judges it: its short id, and its state when this device has it. */
	export type Target = { shortId: string; state?: string };

	/** Whether a run's terminal is retired, and why, in a clause. */
	export type Verdict = { retire: boolean; why: string };

	/** A target in one of these will not need its run again. */
	const CLOSED = new Set(["done", "cancelled"]);

	/**
	 * Whether the terminal of a run whose program reports `status` is done with. A program that
	 * ended is. A live one is only when its agent says it is idle and its issue or job is closed:
	 * idle alone is a turn that ended, which a reply or a job's next fire picks up again.
	 */
	export const verdict = (status: Status, target?: Target): Verdict => {
		if (finished(status.state))
			return { retire: true, why: `its program ${describe(status)}` };
		if (status.state === "running")
			return { retire: false, why: "its agent is working" };
		if (status.state === "waiting")
			return { retire: false, why: "its agent waits on you" };
		if (status.state === "error")
			return { retire: false, why: `it reported ${describe(status)}` };
		if (status.state === "live")
			return {
				retire: false,
				why: "its program has reported no state, so nothing says it is finished",
			};
		if (target === undefined)
			return {
				retire: false,
				why: "its agent is idle, and it has no issue or job to say the work is finished",
			};
		if (target.state === undefined)
			return {
				retire: false,
				why: `its agent is idle, and ${target.shortId} is not on this device`,
			};
		return CLOSED.has(target.state)
			? {
					retire: true,
					why: `${target.shortId} is ${target.state} and its agent is idle`,
				}
			: {
					retire: false,
					why: `its agent is idle and ${target.shortId} is ${target.state}`,
				};
	};

	/** One owned terminal `prune` found, and what it did with it. */
	export type Pruned = {
		run: Run;
		/** The short id of the run's issue or job, as `targetOf` read it. */
		on?: string;
		/** The terminal's address in its runtime. */
		terminal: string;
		outcome: "kept" | "would-retire" | "retired" | "failed";
		why: string;
	};

	/** How long `prune` waits for a program it ended to finish before it leaves the terminal. */
	const ENDING_MS = 10_000;

	/**
	 * The terminals this device's `runs` still have in `runtime`, each judged by `verdict`, a run
	 * stamped with this device's old hostname restamped when it is applied; with
	 * `apply`, each one retired: a live program ended, its final state recorded on the run, then the
	 * terminal removed with its screen and history. A terminal is the run's only when its name is
	 * the run's session and its label names the run, so a terminal kabane did not start is never
	 * touched. The state is read again just before acting, and a terminal already gone is retired.
	 */
	export const prune = async (
		host: Local,
		runtime: Runtime,
		{
			runs,
			targetOf,
			actor,
			apply,
		}: {
			runs: Run[];
			/** The run's target as it is now; read again before each terminal is retired. */
			targetOf: (run: Run) => Promise<Result<Target | undefined>>;
			actor: string;
			apply: boolean;
		},
	): Promise<Result<Pruned[]>> => {
		if (runtime.held === undefined || runtime.remove === undefined)
			return ok([]);
		// Another machine's runs too: one stamped with this device's old hostname is this device's
		// when a terminal here carries its label, which no other device's run can (`reconcile`).
		const candidates = runs.filter(
			(run) => run.runtime === runtime.name && run.session !== STARTING,
		);
		if (candidates.length === 0) return ok([]);
		const held = await runtime.held(candidates.map((run) => run.session));
		if (!held.ok) return held;
		const pruned: Pruned[] = [];
		for (const stored of candidates) {
			for (const terminal of held.value) {
				if (terminal.run !== stored.id || terminal.name !== stored.session)
					continue;
				const one = await pruneOne(host, runtime, {
					stored,
					terminal,
					targetOf,
					actor,
					apply,
				});
				if (!one.ok) return one;
				pruned.push(one.value);
			}
		}
		return ok(pruned);
	};

	/** What `prune` does with one terminal `stored`'s own: judge it, and with `apply`, retire it. */
	const pruneOne = async (
		host: Local,
		runtime: Runtime,
		{
			stored,
			terminal,
			targetOf,
			actor,
			apply,
		}: {
			stored: Run;
			terminal: Runtime.Held;
			targetOf: (run: Run) => Promise<Result<Target | undefined>>;
			actor: string;
			apply: boolean;
		},
	): Promise<Result<Pruned>> => {
		let run = stored;
		if (run.machine !== host.device && apply) {
			const moved = await setMachine(host, run.id, host.device, actor);
			if (!moved.ok) return moved;
			run = { ...run, machine: host.device };
		}
		const target = await targetOf(run);
		const at = {
			run,
			terminal: terminal.address,
			...(run.target === undefined
				? {}
				: {
						on: target.ok
							? (target.value?.shortId ?? run.target.id)
							: run.target.id,
					}),
		};
		if (!target.ok)
			return ok({
				...at,
				outcome: "failed",
				why: `reading ${run.target?.id} failed, so the terminal stays: ${target.error.message}`,
			});
		const seen = verdict(terminal.status, target.value);
		if (!seen.retire || !apply)
			return ok({
				...at,
				outcome: seen.retire ? "would-retire" : "kept",
				why: seen.why,
			});
		const retired = await retire(host, runtime, {
			run,
			terminal: terminal.address,
			listed: terminal.status,
			targetOf,
			actor,
		});
		return ok(
			retired.ok
				? { ...at, ...retired.value }
				: { ...at, outcome: "failed", why: retired.error.message },
		);
	};

	/**
	 * Retire one terminal `verdict` judged done with, judging it again first on its state and its
	 * target's as they are now: an issue reopened since the listing keeps its agent. A terminal gone
	 * meanwhile counts as removed: the last state its program reported is recorded, unless the run
	 * already records a finish, which another reader saw last and keeps.
	 */
	const retire = async (
		host: Local,
		runtime: Runtime,
		{
			run,
			terminal,
			listed,
			targetOf,
			actor,
		}: {
			run: Run;
			terminal: string;
			/** The state the listing read. */
			listed: Status;
			targetOf: (run: Run) => Promise<Result<Target | undefined>>;
			actor: string;
		},
	): Promise<Result<Pick<Pruned, "outcome" | "why">>> => {
		/** The terminal as it is now; undefined once it is gone. */
		const look = async (): Promise<Result<Status | undefined>> => {
			const held = await runtime.held?.([run.session]);
			if (held === undefined) return ok(undefined);
			if (!held.ok) return held;
			return ok(
				held.value.find((one) => one.address === terminal && one.run === run.id)
					?.status,
			);
		};
		const GONE = "its terminal was already removed";
		let last = listed;
		let now = await look();
		if (!now.ok) return now;
		if (now.value === undefined)
			return record(host, run, last, actor, { outcome: "retired", why: GONE });
		last = now.value;
		const target = await targetOf(run);
		if (!target.ok) return target;
		const judged = verdict(last, target.value);
		if (!judged.retire) return ok({ outcome: "kept", why: judged.why });
		if (!finished(last.state)) {
			const stopped = await runtime.stop(terminal);
			if (!stopped.ok) return stopped;
			for (
				const until = Date.now() + ENDING_MS;
				now.ok && now.value !== undefined && !finished(now.value.state);
				now = await look()
			) {
				last = now.value;
				if (Date.now() >= until)
					return err(
						new Error(
							`its program is still ${describe(last)} after ${runtime.name} was told to end it; the terminal stays`,
						),
					);
				await Bun.sleep(200);
			}
			if (!now.ok) return now;
			if (now.value === undefined)
				return record(host, run, last, actor, {
					outcome: "retired",
					why: `${judged.why}; ${GONE}`,
				});
			last = now.value;
		}
		const recorded = await record(host, run, last, actor, {
			outcome: "retired",
			why: judged.why,
		});
		if (!recorded.ok) return recorded;
		const removed = await runtime.remove?.(terminal);
		if (removed !== undefined && !removed.ok) return removed;
		return recorded;
	};

	/**
	 * Records `status` on `run` when its program finished and the stored run does not already say
	 * how it finished; resolves to `done`.
	 */
	const record = async (
		host: Local,
		run: Run,
		status: Status,
		actor: string,
		done: Pick<Pruned, "outcome" | "why">,
	): Promise<Result<Pick<Pruned, "outcome" | "why">>> => {
		if (!finished(status.state)) return ok(done);
		const stored = await host.store.read((db) =>
			select(host.z, db, "id = ?", [run.id]),
		);
		if (!stored.ok) return stored;
		const now = stored.value[0] ?? run;
		if (finished(now.state)) return ok(done);
		const written = await setState(
			host,
			run.id,
			status.state,
			actor,
			status.reason,
		);
		return written.ok ? ok(done) : written;
	};

	const select = (
		z: Host["z"],
		db: Db,
		where: string,
		params: string[],
	): Result<Run[]> => {
		const rows = db
			.query(
				`SELECT * FROM ${TABLE} WHERE ${where} ORDER BY started_at DESC, id DESC`,
			)
			.all(...params);
		const runs: Run[] = [];
		for (const row of rows) {
			const run = fromRow(z, row);
			if (!run.ok) return run;
			runs.push(run.value);
		}
		return ok(runs);
	};

	/** Only `scope`'s runs, or with none, every scope's. */
	const inScope = (
		scope: string | undefined,
		where: string,
		params: string[],
	): [string, string[]] =>
		scope === undefined
			? [where, params]
			: [`scope_uri = ? AND (${where})`, [scope, ...params]];

	/** The runs of `scope`, or of every scope with none, newest first. */
	export const list = (
		host: Store,
		scope: string | undefined,
	): Promise<Result<Run[]>> =>
		host.store.read((db) => select(host.z, db, ...inScope(scope, "1 = 1", [])));

	/**
	 * The runs whose id is `key` or ends with it, case aside, in `scope`, or in every scope with
	 * none.
	 */
	export const find = (
		host: Store,
		scope: string | undefined,
		key: string,
	): Promise<Result<Run[]>> =>
		host.store.read((db) =>
			select(
				host.z,
				db,
				...inScope(scope, "id = ? OR id LIKE ?", [
					key.toUpperCase(),
					`%${key.toUpperCase().replace(/[%_]/g, "")}`,
				]),
			),
		);
}
