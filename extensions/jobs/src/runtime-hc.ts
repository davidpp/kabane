// The runtime adapter: the one file that runs `hc` (herdr core). It starts a program in a
// terminal that outlives kabane, reads its state and screen, types into it and ends it. A run's
// session is the terminal's name.
import type { Host, Result } from "@kabane/extension";
import { err, ok, tryCatch, trySync } from "./result";
import type { Runs } from "./runs";
import type { Runtime } from "./runtime";

export namespace HcRuntime {
	/**
	 * The terminal's name: 1 to 32 of a-z, 0-9, - and _, unique among live terminals. The title's
	 * first 22 such characters, then the run id's last six, so `kabane runs` matches it to its run.
	 */
	export const terminalName = (run: string, title: string): string => {
		const head = title
			.toLowerCase()
			.replace(/[^a-z0-9_-]+/g, "-")
			.slice(0, 22);
		return `${head || "run"}-${run.slice(-6).toLowerCase()}`;
	};

	/** `hc get --json`, the fields the state is read from. */
	type Terminal = {
		state: string;
		status?: { state: string; msg?: string } | null;
		exit_code?: number | null;
		signal?: number | null;
		reason?: string | null;
	};

	const terminalSchema = (z: Host["z"]) =>
		z.object({
			state: z.string(),
			status: z
				.object({ state: z.string(), msg: z.string().optional() })
				.nullish(),
			exit_code: z.number().nullish(),
			signal: z.number().nullish(),
			reason: z.string().nullish(),
		});

	/** `hc ls --all --json`, the fields a terminal is found by; `hc get` reads the rest. */
	const listSchema = (z: Host["z"]) =>
		z.object({
			terminals: z.array(
				z.object({ address: z.string(), name: z.string().nullish() }),
			),
		});

	/** `hc get --json`, with what says whose terminal it is. */
	const heldSchema = (z: Host["z"]) =>
		terminalSchema(z).extend({
			address: z.string(),
			name: z.string().nullish(),
			labels: z.record(z.string(), z.string()).nullish(),
			turn: z.number().optional(),
			status_ms: z.number().nullish(),
		});

	/** The label `kabane run` starts every terminal with: the run's id. */
	export const RUN_LABEL = "kabane.run";

	/**
	 * The addresses of the terminals `hc ls --all --json` printed that carry one of `names`, on this
	 * machine: a run's terminal has its session as its name, and one on another machine
	 * (`machine/t7`) is not this device's.
	 */
	export const listed = (
		z: Host["z"],
		stdout: string,
		names: ReadonlySet<string>,
	): Result<string[]> => {
		const json = trySync((): unknown => JSON.parse(stdout));
		if (!json.ok)
			return err(new Error(`hc ls printed no JSON: ${stdout.slice(0, 200)}`));
		const parsed = listSchema(z).safeParse(json.value);
		if (!parsed.success)
			return err(
				new Error(
					`hc ls --json printed terminals kabane cannot read: ${parsed.error.message}`,
				),
			);
		return ok(
			parsed.data.terminals
				.filter(
					({ address, name }) =>
						name && names.has(name) && !address.includes("/"),
				)
				.map(({ address }) => address),
		);
	};

	/** The terminal `hc get --json` printed, as a held session. */
	export const held = (z: Host["z"], stdout: string): Result<Runtime.Held> => {
		const json = trySync((): unknown => JSON.parse(stdout));
		if (!json.ok)
			return err(new Error(`hc get printed no JSON: ${stdout.slice(0, 200)}`));
		const parsed = heldSchema(z).safeParse(json.value);
		if (!parsed.success)
			return err(
				new Error(
					`hc get --json printed a terminal kabane cannot read: ${parsed.error.message}`,
				),
			);
		const { address, name, labels } = parsed.data;
		const run = labels?.[RUN_LABEL];
		return ok({
			address,
			name: name ?? address,
			...(run === undefined ? {} : { run }),
			status: stateOf(parsed.data),
			turn: parsed.data.turn,
			statusAt: parsed.data.status_ms ?? undefined,
		});
	};

	/** hc's error envelope on a failed `--json` call. */
	const errorSchema = (z: Host["z"]) =>
		z.object({ error: z.object({ message: z.string() }) });

	/**
	 * A terminal's run state; null is a terminal hc no longer has. `status.state` is the program's
	 * own word (idle, working, done, blocked or error) and is null when it never said. A program
	 * that never said is `live`, never a guessed running or idle. Values recorded from real output
	 * are pinned in `runtime-hc.test.ts`.
	 */
	export const stateOf = (terminal: Terminal | null): Runs.Status => {
		if (terminal === null) return { state: "ended" };
		if (terminal.state === "finished") {
			if (terminal.reason === "killed") return { state: "ended" };
			if (terminal.exit_code)
				return { state: "failed", reason: `exit code ${terminal.exit_code}` };
			if (terminal.signal)
				return { state: "failed", reason: `signal ${terminal.signal}` };
			if (
				terminal.exit_code === 0 &&
				(terminal.reason == null || terminal.reason === "exited")
			)
				return { state: "ended" };
			return {
				state: "failed",
				reason: terminal.reason ?? "unknown exit status",
			};
		}
		if (terminal.state !== "live") return { state: "live" };
		const word = terminal.status?.state;
		if (word === "error")
			return { state: "error", reason: terminal.status?.msg };
		if (word === "working") return { state: "running" };
		if (word === "blocked") return { state: "waiting" };
		if (word === "idle" || word === "done") return { state: "idle" };
		return { state: "live" };
	};

	/** The run state `hc get --json` printed, or an err naming hc when it is not that shape. */
	export const seen = (z: Host["z"], stdout: string): Result<Runs.Status> => {
		const json = trySync((): unknown => JSON.parse(stdout));
		if (!json.ok)
			return err(new Error(`hc get printed no JSON: ${stdout.slice(0, 200)}`));
		const parsed = terminalSchema(z).safeParse(json.value);
		return parsed.success
			? ok(stateOf(parsed.data))
			: err(
					new Error(
						`hc get --json printed a terminal kabane cannot read: ${parsed.error.message}`,
					),
				);
	};

	/** Why hc cannot be used, or undefined when it is on PATH. */
	export const missing = (path = process.env.PATH): string | undefined =>
		Bun.which("hc", { PATH: path ?? "" }) === null
			? "hc (herdr core) is not on PATH: kabane run starts every recipe in an hc terminal. Install it, or put it on PATH"
			: undefined;

	type Ran = { code: number; stdout: string; stderr: string };

	const NOT_FOUND = 3;

	const exec = (args: readonly string[]): Promise<Result<Ran>> =>
		tryCatch(async () => {
			const child = Bun.spawn(["hc", ...args], {
				stdin: "ignore",
				stdout: "pipe",
				stderr: "pipe",
			});
			const [stdout, stderr, code] = await Promise.all([
				new Response(child.stdout).text(),
				new Response(child.stderr).text(),
				child.exited,
			]);
			return { code, stdout, stderr };
		});

	/** hc's own message for a failed call: its JSON error, else the line it printed. */
	const failure = (z: Host["z"], command: string, ran: Ran): Error => {
		const text = (ran.stdout.trim() || ran.stderr.trim()).split("\n")[0] ?? "";
		const json = trySync((): unknown => JSON.parse(text));
		const parsed = json.ok ? errorSchema(z).safeParse(json.value) : undefined;
		const message = parsed?.success ? parsed.data.error.message : text;
		return new Error(
			`hc ${command} failed (exit ${ran.code})${message ? `: ${message}` : ""}`,
		);
	};

	/**
	 * `hc send`'s argv. `--force`: hc refuses to type into a terminal whose program reported
	 * blocked, and kabane types what it is asked to.
	 */
	export const sendArgs = (terminal: string, text: string): string[] => [
		"--json",
		"--force",
		terminal,
		text,
	];

	/**
	 * Why `terminal` cannot be handed to hc, or undefined when it names one. hc reads an empty
	 * terminal as none given and picks one from the caller's scope, which may be the human's own.
	 */
	const unnamed = (terminal: string): string | undefined =>
		terminal.trim() === ""
			? "This run has no terminal: its start never recorded one"
			: undefined;

	const LOCAL_ADDRESS = /^t[a-z0-9]+$/;
	export const startedSession = (
		z: Host["z"],
		name: string,
		stdout: string,
	): Result<{ name: string; address: string }> => {
		const json = trySync((): unknown => JSON.parse(stdout));
		if (!json.ok) return json;
		const parsed = z
			.object({
				address: z.string().regex(LOCAL_ADDRESS),
				name: z.literal(name),
			})
			.safeParse(json.value);
		return parsed.success
			? ok(parsed.data)
			: err(
					new Error(
						`hc run did not return a local address for ${name}: ${parsed.error.message}`,
					),
				);
	};

	/** The runtime over the `hc` on PATH; `z` is the host's, which reads hc's JSON. */
	export const runtime = (z: Host["z"]): Runtime => {
		/** Why hc cannot act on `terminal`: it is unnamed, or hc is not on PATH. */
		const refused = (terminal: string): string | undefined =>
			unnamed(terminal) ?? missing();

		const call = async (
			command: string,
			terminal: string,
			args: readonly string[],
		): Promise<Result<string>> => {
			const blocked = refused(terminal);
			if (blocked !== undefined) return err(new Error(blocked));
			const ran = await exec([command, ...args]);
			if (!ran.ok) return ran;
			return ran.value.code === 0
				? ok(ran.value.stdout)
				: err(failure(z, command, ran.value));
		};

		const inspect = async (
			address: string,
		): Promise<Result<Runtime.Held | undefined>> => {
			const blocked = refused(address);
			if (blocked !== undefined) return err(new Error(blocked));
			if (!LOCAL_ADDRESS.test(address))
				return err(new Error(`Not a local hc address: ${address}`));
			const ran = await exec(["get", "--json", address]);
			if (!ran.ok) return ran;
			if (ran.value.code === NOT_FOUND) return ok(undefined);
			if (ran.value.code !== 0) return err(failure(z, "get", ran.value));
			return held(z, ran.value.stdout);
		};

		return {
			name: "hc",
			inspect,
			missing: () => missing(),
			start: async ({ run, title, argv, cwd, labels }) => {
				const name = terminalName(run, title);
				const started = await call("run", name, [
					"--bg",
					"--json",
					"--no-parent",
					"--cwd",
					cwd,
					"--name",
					name,
					...Object.entries(labels).flatMap(([key, value]) => [
						"--label",
						`${key}=${value}`,
					]),
					"--",
					...argv,
				]);
				if (!started.ok) return started;
				return startedSession(z, name, started.value);
			},
			get: async (terminal) => {
				const blocked = refused(terminal);
				if (blocked !== undefined) return err(new Error(blocked));
				const ran = await exec(["get", "--json", terminal]);
				if (!ran.ok) return ran;
				if (ran.value.code === NOT_FOUND) return ok(stateOf(null));
				if (ran.value.code !== 0) return err(failure(z, "get", ran.value));
				return seen(z, ran.value.stdout);
			},
			read: (terminal) => call("read", terminal, [terminal]),
			send: async (terminal, text) => {
				const sent = await call("send", terminal, sendArgs(terminal, text));
				return sent.ok ? ok(undefined) : sent;
			},
			stop: async (terminal) => {
				const stopped = await call("kill", terminal, ["--json", terminal]);
				return stopped.ok ? ok(undefined) : stopped;
			},
			held: async (names) => {
				const blocked = missing();
				if (blocked !== undefined) return err(new Error(blocked));
				const ls = await exec(["ls", "--all", "--json"]);
				if (!ls.ok) return ls;
				if (ls.value.code !== 0) return err(failure(z, "ls", ls.value));
				const addresses = listed(z, ls.value.stdout, new Set(names));
				if (!addresses.ok) return addresses;
				const found: Runtime.Held[] = [];
				for (const address of addresses.value) {
					const one = await inspect(address);
					if (!one.ok) return one;
					if (one.value) found.push(one.value);
				}
				return ok(found);
			},
			remove: async (terminal) => {
				const blocked = refused(terminal);
				if (blocked !== undefined) return err(new Error(blocked));
				const ran = await exec(["rm", "--json", terminal]);
				if (!ran.ok) return ran;
				return ran.value.code === 0 || ran.value.code === NOT_FOUND
					? ok(undefined)
					: err(failure(z, "rm", ran.value));
			},
			attach: async (terminal) => {
				const blocked = refused(terminal);
				if (blocked !== undefined) return err(new Error(blocked));
				return tryCatch(
					() =>
						Bun.spawn(["hc", "attach", terminal], {
							stdio: ["inherit", "inherit", "inherit"],
						}).exited,
				);
			},
		};
	};
}
