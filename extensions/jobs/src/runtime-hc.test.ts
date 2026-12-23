import { expect, it } from "bun:test";
import { err, ok, tryCatch, trySync } from "@kabane/core";
import { z } from "zod";
import { Kabane } from "./result";
import { HcRuntime } from "./runtime-hc";

Kabane.bind({ result: { ok, err, tryCatch, trySync } });

// `hc get --json` output from hc 0.1.21, trimmed to the fields the state is read from. The first
// two are a terminal running a shell one-liner kabane started (`status` stays null: a shell never
// reports one), live and then after `hc kill`; the third is a Claude Code terminal mid-turn.
const SHELL_LIVE = JSON.parse(
	'{"address":"t22","exit_code":null,"finished_ms":null,"labels":{"kabane.run":"probe","kabane.sandbox":"1"},"name":"kabane-probe-1","reason":null,"signal":null,"state":"live","status":null,"status_ms":null,"turn":0}',
);
const SHELL_KILLED = JSON.parse(
	'{"address":"t22","exit_code":null,"finished_ms":1794853320484,"labels":{"kabane.run":"probe","kabane.sandbox":"1"},"name":"kabane-probe-1","reason":"killed","signal":1,"state":"finished","status":null,"status_ms":null,"turn":0}',
);
const CLAUDE_WORKING = JSON.parse(
	'{"labels":{"kabane.issue":"JCAB-426"},"name":"jcab-426-tracer","reason":null,"state":"live","status":{"app":"claude-code","state":"working"},"turn":13}',
);
// The other words hc's schema gives `status.state` (`hc schema`, Status): idle, done, blocked, error.
const claude = (state: string) => ({
	...CLAUDE_WORKING,
	status: { app: "claude-code", state },
});

it("maps hc's terminal state and the program's status word to a run state", () => {
	expect(HcRuntime.stateOf(CLAUDE_WORKING)).toEqual({ state: "running" });
	expect(HcRuntime.stateOf(claude("blocked"))).toEqual({ state: "waiting" });
	expect(HcRuntime.stateOf(claude("starting"))).toEqual({ state: "live" });
	expect(HcRuntime.stateOf({ ...claude("idle"), state: "unknown" })).toEqual({
		state: "live",
	});
	for (const word of ["idle", "done"])
		expect(HcRuntime.stateOf(claude(word))).toEqual({ state: "idle" });
	expect(
		HcRuntime.stateOf({
			...CLAUDE_WORKING,
			status: { state: "error", msg: "Interrupted" },
		}),
	).toEqual({ state: "error", reason: "Interrupted" });
	expect(
		HcRuntime.stateOf({ ...SHELL_KILLED, reason: "exited", exit_code: 7 }),
	).toEqual({ state: "failed", reason: "exit code 7" });
	// A program that never reported is live, whatever its turn count: kabane guesses no status.
	expect(HcRuntime.stateOf(SHELL_LIVE)).toEqual({ state: "live" });
	expect(HcRuntime.stateOf({ ...SHELL_LIVE, turn: 2 })).toEqual({
		state: "live",
	});
	expect(HcRuntime.stateOf(SHELL_KILLED)).toEqual({ state: "ended" });
	expect(HcRuntime.stateOf(null)).toEqual({ state: "ended" });
});

it("reads hc get's JSON through a schema, and refuses a shape hc does not print", () => {
	expect(HcRuntime.seen(z, JSON.stringify(CLAUDE_WORKING))).toEqual(
		ok({ state: "running" }),
	);
	const renamed = HcRuntime.seen(
		z,
		JSON.stringify({ ...CLAUDE_WORKING, state: undefined, phase: "live" }),
	);
	expect(renamed.ok).toBe(false);
	if (!renamed.ok)
		expect(renamed.error.message).toContain("hc get --json printed a terminal");
	const typed = HcRuntime.seen(
		z,
		JSON.stringify({ ...CLAUDE_WORKING, status: "working" }),
	);
	expect(typed.ok).toBe(false);
	const text = HcRuntime.seen(z, "not json");
	expect(text.ok).toBe(false);
	if (!text.ok) expect(text.error.message).toContain("hc get printed no JSON");
});

it("passes --force to hc send, before the terminal and the text", () => {
	// Without it hc exits 9 on a terminal whose program reported blocked, and types nothing.
	expect(HcRuntime.sendArgs("t3m", "hi there")).toEqual([
		"--json",
		"--force",
		"t3m",
		"hi there",
	]);
});

it("keeps the local address from hc run only for the requested name", () => {
	const session = { name: "probe", address: "t1y4" };
	expect(HcRuntime.startedSession(z, "probe", JSON.stringify(session))).toEqual(
		ok(session),
	);
	expect(HcRuntime.startedSession(z, "other", JSON.stringify(session)).ok).toBe(
		false,
	);
	expect(
		HcRuntime.startedSession(
			z,
			"probe",
			JSON.stringify({ ...session, address: "foreign/t1y4" }),
		).ok,
	).toBe(false);
});

it("names hc when it is not on PATH", () => {
	expect(HcRuntime.missing("/nonexistent")).toContain(
		"hc (herdr core) is not on PATH",
	);
});

it("names a terminal from the title and the run id's last six, within hc's rules", () => {
	expect(HcRuntime.terminalName("01M7JT0TFJB7MF38VYDWCG8PKX", "research")).toBe(
		"research-cg8pkx",
	);
	const long = HcRuntime.terminalName(
		"01M7JT0TFJB7MF38VYDWCG8PKX",
		"Preliminary Research: the long one",
	);
	expect(long).toBe("preliminary-research-t-cg8pkx");
	expect(long).toMatch(/^[a-z0-9_-]{1,32}$/);
});

it("refuses an empty or blank terminal in every method before it looks for hc", async () => {
	// With PATH emptied, a method that went on to hc would fail naming hc instead.
	const path = process.env.PATH;
	process.env.PATH = "/nonexistent";
	try {
		const hc = HcRuntime.runtime(z);
		for (const terminal of ["", "  "]) {
			const calls = [
				hc.get(terminal),
				hc.inspect(terminal),
				hc.read?.(terminal),
				hc.send?.(terminal, "yes"),
				hc.stop(terminal),
				hc.attach?.(terminal),
				hc.remove?.(terminal),
			];
			for (const result of await Promise.all(calls)) {
				expect(result?.ok).toBe(false);
				if (result !== undefined && !result.ok)
					expect(result.error.message).toBe(
						"This run has no terminal: its start never recorded one",
					);
			}
		}
	} finally {
		process.env.PATH = path;
	}
});

// `hc ls --all --json` and `hc get --json` from hc 0.1.23, trimmed: a run kabane started, idle,
// beside a terminal of the human's that has no name and one with a name and no kabane label. The
// terminal on another machine is written from hc's help (`machine/t7`), not recorded.
const LISTED = JSON.stringify({
	hidden_finished: 0,
	machines: [],
	terminals: [
		{ address: "t1c2", agent: "fish", state: "live", turn: 0 },
		{ address: "t1g0", name: "jcab769-foreign", state: "live" },
		{ address: "t1g2", name: "probe-fayp8z", state: "live", status: "idle" },
		{ address: "vps/t3", name: "build", state: "live" },
	],
});
const PROBE_IDLE = JSON.stringify({
	address: "t1g2",
	exit_code: null,
	labels: {
		"kabane.issue": "JGIT-2",
		"kabane.run": "01M962JCPG6Z64537XJCFAYP8Z",
		"kabane.sandbox": "1",
	},
	name: "probe-fayp8z",
	reason: null,
	signal: null,
	state: "live",
	status: { app: "probe", state: "idle" },
	turn: 0,
});

it("lists this machine's terminals with a given name from hc ls, and reads whose each is from hc get", () => {
	const names = new Set(["jcab769-foreign", "probe-fayp8z", "build"]);
	expect(HcRuntime.listed(z, LISTED, names)).toEqual(ok(["t1g0", "t1g2"]));
	expect(HcRuntime.listed(z, LISTED, new Set(["probe-fayp8z"]))).toEqual(
		ok(["t1g2"]),
	);
	expect(HcRuntime.listed(z, "{}", names).ok).toBe(false);
	expect(HcRuntime.held(z, PROBE_IDLE)).toEqual(
		ok({
			address: "t1g2",
			name: "probe-fayp8z",
			run: "01M962JCPG6Z64537XJCFAYP8Z",
			status: { state: "idle" },
			turn: 0,
		}),
	);
	// A terminal kabane did not start carries no run.
	expect(
		HcRuntime.held(
			z,
			JSON.stringify({ ...SHELL_LIVE, address: "t1g0", labels: {} }),
		),
	).toEqual(
		ok({
			address: "t1g0",
			name: "kabane-probe-1",
			status: { state: "live" },
			turn: 0,
		}),
	);
});
