// Only a job fire records a local address. History, manual recipes (even on this job)
// and another device's runs confer no authority to stop, wake or remove a terminal.
import type { Result } from "@kabane/extension";
import type { JobsHost } from "./jobs-host";
import { err, ok } from "./result";
import { Runs } from "./runs";
import type { Runtime } from "./runtime";

type Device = { host: JobsHost; runtime: Runtime };
export type Observation = { run: Runs.Run; terminal?: Runtime.Held };

const inspect = async (
	runtime: Runtime,
	run: Runs.Run,
	address: string,
): Promise<Result<Runtime.Held | undefined>> => {
	const now = await runtime.inspect(address);
	if (!now.ok || !now.value) return now;
	const one = now.value;
	if (one.address !== address || one.name !== run.session || one.run !== run.id)
		return err(
			new Error(
				`cannot verify ${runtime.name} terminal ${address} belongs to run ${run.id}; leaving it alone`,
			),
		);
	return now;
};

export const observeJobRun = async (
	{ host, runtime }: Device,
	{ run, address }: Runs.JobRun,
	actor: string,
): Promise<Result<Observation>> => {
	if (run.runtime !== runtime.name || run.session === Runs.STARTING)
		return ok({ run });
	if (address === undefined) {
		if (Runs.finished(run.state) || runtime.missing() !== undefined)
			return ok({ run });
		const current = await Runs.reconcile(host, runtime, [run], actor);
		return current.ok ? ok({ run: current.value[0] ?? run }) : current;
	}
	if (run.state === "failed") {
		const released = await Runs.release(host, run.id);
		return released.ok ? ok({ run }) : released;
	}
	const held = await inspect(runtime, run, address);
	if (!held.ok) return held;
	const current = await Runs.observe(
		host,
		run,
		held.value?.status ?? { state: "ended" },
		actor,
	);
	if (!current.ok) return current;
	if (!held.value || current.value.state === "failed") {
		const released = await Runs.release(host, run.id);
		if (!released.ok) return released;
	}
	return ok({ run: current.value, terminal: held.value });
};

/** After the attention hook: hc has no conditional kill, so check the same idle turn last. */
export const cleanJobRun = async (
	d: Device,
	{ run, terminal }: Observation,
	actor: string,
	fresh: boolean,
): Promise<Result<void>> => {
	if (!terminal || !(run.state === "ended" || (fresh && run.state === "idle")))
		return ok(undefined);
	const { runtime, host } = d;
	const { address } = terminal;
	if (!runtime.remove)
		return err(new Error(`${runtime.name} cannot remove terminal ${address}`));
	if (run.state === "idle") {
		const last = await inspect(runtime, run, address);
		if (!last.ok) return last;
		if (
			!last.value ||
			last.value.status.state !== "idle" ||
			last.value.turn !== terminal.turn ||
			last.value.statusAt !== terminal.statusAt
		)
			return ok(undefined);
		const stopped = await runtime.stop(address);
		if (!stopped.ok) return stopped;
		const after = await observeJobRun(d, { run, address }, actor);
		if (!after.ok) return after;
		if (!after.value.terminal || after.value.run.state !== "ended")
			return ok(undefined);
	}
	// A delayed stop or failed removal stays pending across ticks, even once recorded ended.
	const final = await inspect(runtime, run, address);
	if (!final.ok) return final;
	if (final.value) {
		if (final.value.status.state !== "ended") return ok(undefined);
		const removed = await runtime.remove(address);
		if (!removed.ok) return removed;
	}
	return Runs.release(host, run.id);
};
