// `kabane runs [--all] [--ended]` and `kabane runs attach|read|send|stop <id>`. A run's state is what its
// runtime says: every listing reads this device's unfinished runs from the runtime first and
// writes back the ones that moved. A run started on another device, or in a runtime this kabane
// does not have, shows what was last recorded.
import { basename } from "node:path";
import type { Extension, Host, Outcome, Result } from "@kabane/extension";
import { Harness } from "./harness";
import type { JobsHost } from "./jobs-host";
import { ok } from "./result";
import { projectOf, shortIdOf } from "./run-command";
import { Runs } from "./runs";
import type { Runtime } from "./runtime";

const USAGE =
	"kabane runs [--all] [--ended] | kabane runs attach|read|stop <id> | kabane runs send <id> <text> | kabane runs prune [--all] [--dry-run]";

/** "4m", "2h", "3d": how long ago `iso` was. */
const age = (iso: string, now = Date.now()): string => {
	const seconds = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
	if (seconds < 60) return `${seconds}s`;
	if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
	if (seconds < 86_400) return `${Math.floor(seconds / 3600)}h`;
	return `${Math.floor(seconds / 86_400)}d`;
};

export const pad = (rows: string[][]): string => {
	const widths = rows[0]?.map((_, column) =>
		Math.max(...rows.map((row) => row[column]?.length ?? 0)),
	);
	return rows
		.map((row) =>
			row
				.map((cell, column) => cell.padEnd(widths?.[column] ?? 0))
				.join("  ")
				.trimEnd(),
		)
		.join("\n");
};

/**
 * A scope's name as a reader knows it: its id, the folder's name when the id is a path (a
 * repository's scope), or the URI when it has none.
 */
const projectName = (host: Host, uri: string): string => {
	const id = host.scope.idOf(uri);
	return id.ok ? basename(id.value) : uri;
};

/**
 * The one run `key` names, its whole id or the end of it, on this device: looked for in the
 * project of `cwd` first, then in every scope, so a command printed in one folder works in any.
 * One stamped with another machine whose session the runtime here has is this device's, and is
 * restamped (`Runs.reconcile`).
 */
const resolve = async (
	host: JobsHost,
	runtime: Runtime,
	{ cwd, actor }: Pick<Extension.Ctx, "cwd" | "actor">,
	key: string | undefined,
	verb: string,
): Promise<{ ok: true; value: Runs.Run } | { ok: false; outcome: Outcome }> => {
	const fail = (outcome: Outcome) => ({ ok: false as const, outcome });
	if (key === undefined)
		return fail(host.outcome.usage(`runs ${verb} needs a run id`, USAGE));
	const here = await host.scope.detect(cwd);
	if (!here.ok) return fail(host.outcome.failure(here.error));
	let found: Runs.Run[] = [];
	if (here.value !== null) {
		const inProject = await Runs.find(host, here.value.scopeUri, key);
		if (!inProject.ok) return fail(host.outcome.failure(inProject.error));
		found = inProject.value;
	}
	if (found.length === 0) {
		const anywhere = await Runs.find(host, undefined, key);
		if (!anywhere.ok) return fail(host.outcome.failure(anywhere.error));
		found = anywhere.value;
	}
	const [first, other] = found;
	if (first === undefined)
		return fail(
			host.outcome.failure(
				`No run "${key}" in any project; kabane runs --all --ended lists them all`,
			),
		);
	if (other !== undefined)
		return fail(
			host.outcome.failure(
				`"${key}" names ${found.length} runs (${found.map((r) => `${r.id} in ${projectName(host, r.scope)}`).join(", ")}); give more of the id`,
			),
		);
	let run = first;
	if (run.machine !== host.device && runtime.missing() === undefined) {
		const claimed = await Runs.reconcile(host, runtime, [run], actor);
		if (!claimed.ok) return fail(host.outcome.failure(claimed.error));
		run = claimed.value[0] ?? run;
	}
	if (run.machine !== host.device)
		return fail(
			host.outcome.failure(
				`Run ${run.id} runs on ${run.machine}, not on this device (${host.device}); ${verb} it there`,
			),
		);
	return { ok: true, value: run };
};

/** `attach`, `read`, `send` or `stop` on one run of this device. */
type Operation = { run: Runs.Run; verb: string; words: string[] };

const operate = async (
	host: JobsHost,
	runtime: Runtime,
	actor: string,
	{ run, verb, words }: Operation,
): Promise<Outcome> => {
	if (run.runtime !== runtime.name)
		return host.outcome.failure(
			`Run ${run.id} runs in ${run.runtime}, which this kabane does not have`,
		);
	// The run's own terminal, by its address: its name is free again once it is removed, and a
	// terminal kabane did not start for this run can take it.
	let terminal = run.session;
	if (runtime.held !== undefined && run.session !== Runs.STARTING) {
		const held = await runtime.held([run.session]);
		if (!held.ok) return host.outcome.failure(held.error);
		const own = held.value.find((one) => one.run === run.id);
		if (own === undefined)
			return host.outcome.failure(
				`Run ${run.id} has no terminal left in ${run.runtime}: it was removed, by kabane runs prune or by hand${held.value.length > 0 ? `, and ${run.session} now names a terminal kabane did not start for it` : ""}. The run stays in kabane runs --ended`,
			);
		terminal = own.address;
	}
	const lacks = (operation: string) =>
		host.outcome.failure(
			`Run ${run.id} runs in ${run.runtime}, which has no terminal to ${operation}`,
		);
	if (verb === "read") {
		if (runtime.read === undefined) return lacks("read");
		const screen = await runtime.read(terminal);
		return screen.ok
			? host.outcome.success(
					{ run: run.id, screen: screen.value },
					screen.value.trimEnd(),
				)
			: host.outcome.failure(screen.error);
	}
	if (verb === "send") {
		if (words.length === 0)
			return host.outcome.usage("runs send needs the text to type", USAGE);
		if (runtime.send === undefined) return lacks("send to");
		const text = words.join(" ");
		const sent = await runtime.send(terminal, text);
		return sent.ok
			? host.outcome.success(
					{ run: run.id, sent: text },
					`Sent to ${run.session}.`,
				)
			: host.outcome.failure(sent.error);
	}
	if (verb === "stop") {
		const state = await Runs.stop(host, runtime, run, actor, terminal);
		if (!state.ok) return host.outcome.failure(state.error);
		return host.outcome.success(
			{ run: run.id, state: state.value },
			`Stopped ${run.session}; run ${run.id} is ${state.value}.`,
		);
	}
	if (runtime.attach === undefined) return lacks("attach to");
	const attached = await runtime.attach(terminal);
	if (!attached.ok) return host.outcome.failure(attached.error);
	return attached.value === 0
		? host.outcome.success({ run: run.id }, "")
		: host.outcome.failure(
				`${run.runtime} attach exited with ${attached.value}`,
			);
};

/** What removing a terminal loses and keeps, said before and after it happens. */
const LOSES =
	"A removed terminal takes its screen and history with it: kabane runs read has nothing left to print. The run stays in kabane runs --ended, what the agent wrote on its issue or job stays there, and the harness keeps its own transcript where it always does.";

const PRUNED: Record<Runs.Pruned["outcome"], string> = {
	retired: "Removed",
	"would-retire": "Would remove",
	kept: "Kept",
	failed: "Could not remove",
};

/** The switches `runs prune` takes; `as` is kabane's own, read before any command runs. */
const PRUNE_FLAGS = new Set(["all", "dry-run"]);

/**
 * Why `runs prune`'s flags cannot be trusted, or undefined: an unknown one, or a value on a
 * switch. Either would otherwise remove what the caller meant only to preview.
 */
const misflagged = (
	flags: Record<string, string | boolean | string[]>,
): string | undefined => {
	for (const [name, value] of Object.entries(flags)) {
		if (name === "as") continue;
		if (!PRUNE_FLAGS.has(name)) return `Unknown flag for runs prune: --${name}`;
		if (value !== true)
			return `--${name} takes no value; give it on its own, as --${name}`;
	}
	return undefined;
};

/**
 * `kabane runs prune`: the terminals of this project's runs, or every project's with `all`, that
 * `Runs.verdict` judges done with, removed; with `dryRun`, only said.
 */
const prune = async (
	host: JobsHost,
	runtime: Runtime,
	actor: string,
	{ scope, dryRun }: { scope: string | undefined; dryRun: boolean },
): Promise<Outcome> => {
	const missing = runtime.missing();
	if (missing !== undefined) return host.outcome.failure(missing);
	const stored = await Runs.list(host, scope);
	if (!stored.ok) return host.outcome.failure(stored.error);
	// Read on every call, never cached: an issue reopened mid-prune keeps its agent (JCAB-772).
	const targetOf = async (
		run: Runs.Run,
	): Promise<Result<Runs.Target | undefined>> => {
		if (run.target === undefined) return ok(undefined);
		const { id } = run.target;
		const task = await host.record.get({ id });
		if (!task.ok) return task;
		return ok(
			task.value
				? {
						shortId: task.value.shortId ?? id,
						...(task.value.state ? { state: task.value.state } : {}),
					}
				: { shortId: id },
		);
	};
	const pruned = await Runs.prune(host, runtime, {
		runs: stored.value,
		targetOf,
		actor,
		apply: !dryRun,
	});
	if (!pruned.ok) return host.outcome.failure(pruned.error);
	const where = scope === undefined ? "" : " of this project";
	if (pruned.value.length === 0)
		return host.outcome.success(
			{ pruned: [] },
			`No ${runtime.name} terminals of runs${where} are left to prune.`,
		);
	const lines = [];
	for (const { run, on, terminal, outcome, why } of pruned.value) {
		lines.push(
			`${PRUNED[outcome]} ${run.session} (${terminal}) of run ${run.id} (${run.recipe.name}${on ? ` on ${on}` : ""}): ${why}.`,
		);
	}
	const removes = pruned.value.some(
		({ outcome }) => outcome === "retired" || outcome === "would-retire",
	);
	const failed = pruned.value.some(({ outcome }) => outcome === "failed");
	const text = [...lines, ...(removes ? ["", LOSES] : [])].join("\n");
	const json = {
		pruned: pruned.value.map(({ run, terminal, outcome, why }) => ({
			run: run.id,
			session: run.session,
			terminal,
			outcome,
			why,
		})),
	};
	return failed
		? { exitCode: 1, json, text }
		: host.outcome.success(json, text);
};

export const runsCommand = (
	host: JobsHost,
	runtime: Runtime,
): Extension.Command => {
	const listing = async (
		ctx: Extension.Ctx,
		/** One project's scope, or none for every project's runs. */
		scope: string | undefined,
		ended: boolean,
	): Promise<Outcome> => {
		const stored = await Runs.list(host, scope);
		if (!stored.ok) return host.outcome.failure(stored.error);
		// Without the runtime nothing can be read, so the recorded states stand.
		const runs =
			runtime.missing() === undefined
				? await Runs.reconcile(host, runtime, stored.value, ctx.actor)
				: ok(stored.value);
		if (!runs.ok) return host.outcome.failure(runs.error);
		const shown = runs.value.filter(
			(run) => ended || !Runs.finished(run.state),
		);
		// A target, an issue or a job, shows its short id.
		const targets = new Map<string, string>();
		for (const { target } of shown)
			if (target && !targets.has(target.id))
				targets.set(target.id, await shortIdOf(host, target.id));
		if (shown.length === 0) {
			const where = scope === undefined ? "" : " in this project";
			const more = [
				ended ? undefined : "--ended shows ended ones",
				scope === undefined ? undefined : "--all shows every project's",
			].filter(Boolean);
			return host.outcome.success(
				{ runs: [] },
				`No runs${ended ? "" : " in flight"}${where}${more.length > 0 ? `; ${more.join(", ")}` : ""}.`,
			);
		}
		const here = host.device;
		const rows = shown.map((run) => [
			run.id,
			...(scope === undefined ? [projectName(host, run.scope)] : []),
			run.machine === here
				? Runs.describe(run)
				: `${Runs.describe(run)} (on ${run.machine})`,
			run.recipe.name,
			run.target === undefined
				? "-"
				: (targets.get(run.target.id) ?? run.target.id),
			run.session,
			age(run.startedAt),
			run.harness === undefined ? "-" : Harness.line(run.harness),
		]);
		return host.outcome.success(
			{ runs: shown },
			pad([
				[
					"ID",
					...(scope === undefined ? ["PROJECT"] : []),
					"STATE",
					"RECIPE",
					"TARGET",
					"TERMINAL",
					"AGE",
					"HARNESS",
				],
				...rows,
			]),
		);
	};

	return {
		name: "runs",
		summary:
			"List recipe runs; attach to, read, send to or stop one; prune the terminals of finished ones",
		usage: USAGE,
		run: async (args, ctx) => {
			const [verb, key, ...words] = args.positionals;
			if (verb === undefined) {
				const ended = host.args.flagBool(args, "ended");
				if (host.args.flagBool(args, "all"))
					return listing(ctx, undefined, ended);
				const project = await projectOf(host, ctx.cwd, "runs");
				if (!project.ok) return project.outcome;
				return listing(ctx, project.value.scopeUri, ended);
			}
			if (verb === "prune") {
				if (key !== undefined)
					return host.outcome.usage(
						`Unexpected arguments: ${args.positionals.slice(1).join(" ")}`,
						USAGE,
					);
				const wrong = misflagged(args.flags);
				if (wrong !== undefined) return host.outcome.usage(wrong, USAGE);
				const dryRun = host.args.flagBool(args, "dry-run");
				if (host.args.flagBool(args, "all"))
					return prune(host, runtime, ctx.actor, { scope: undefined, dryRun });
				const project = await projectOf(host, ctx.cwd, "runs prune");
				if (!project.ok) return project.outcome;
				return prune(host, runtime, ctx.actor, {
					scope: project.value.scopeUri,
					dryRun,
				});
			}
			if (!["attach", "read", "send", "stop"].includes(verb))
				return host.outcome.usage(`Unknown runs subcommand: ${verb}`, USAGE);
			if (verb !== "send" && words.length > 0)
				return host.outcome.usage(
					`Unexpected arguments: ${words.join(" ")}`,
					USAGE,
				);
			const found = await resolve(host, runtime, ctx, key, verb);
			if (!found.ok) return found.outcome;
			return operate(host, runtime, ctx.actor, {
				run: found.value,
				verb,
				words,
			});
		},
	};
};
