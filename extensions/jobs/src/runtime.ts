// What a run starts in. A runtime starts a program, reports its state and ends it; the name
// `start` returns is the run's `session`. A terminal is optional:
// a runtime without one has no `read`, `send` or `attach`, and `kabane runs` says so.
import type { Result } from "@kabane/extension";
import type { Runs } from "./runs";

export type Runtime = {
	/** The name a run row stores in `runtime`. */
	name: string;
	/** Why the runtime cannot start anything here, or undefined. */
	missing(): string | undefined;
	/** The session name and the local address unique to this start. */
	start(
		start: Runtime.Start,
	): Promise<Result<{ name: string; address: string }>>;
	/** A local session at this address, including its identity; undefined once removed. */
	inspect(address: string): Promise<Result<Runtime.Held | undefined>>;
	get(session: string): Promise<Result<Runs.Status>>;
	stop(session: string): Promise<Result<void>>;
	/** The session's screen. */
	read?(session: string): Promise<Result<string>>;
	/** Types `text` into the session. */
	send?(session: string, text: string): Promise<Result<void>>;
	/** Puts this terminal on the session until the human detaches; resolves to the exit code. */
	attach?(session: string): Promise<Result<number>>;
	/**
	 * The sessions the runtime still holds under one of `names`, finished ones included; a name a
	 * finished session left can be held again by another.
	 */
	held?(names: readonly string[]): Promise<Result<Runtime.Held[]>>;
	/** Removes a finished session, and its screen and history with it; one already gone is removed. */
	remove?(session: string): Promise<Result<void>>;
};

export namespace Runtime {
	export type Start = {
		/** The run's id. */
		run: string;
		/** A short human name for what runs, such as the recipe's. */
		title: string;
		argv: readonly string[];
		cwd: string;
		labels: Readonly<Record<string, string>>;
	};

	/** A session the runtime holds. */
	export type Held = {
		/** The runtime's handle for this one session, which stays unique when its name is reused. */
		address: string;
		/** The handle `start` returned. */
		name: string;
		/** The run its start labelled it with; undefined on a session kabane did not start. */
		run?: string;
		status: Runs.Status;
		/** Changes when a reporting program completes another turn or changes status. */
		turn?: number;
		statusAt?: number;
	};
}
