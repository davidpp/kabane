/**
 * Concise reads reach a reader on a pipe whole. The entry ends with process.exit, so output still
 * queued when it runs is lost: a reader on a pipe (a panel's `exec`, a shell pipeline) used to get
 * the JSON cut at a 512-byte multiple with exit code 0.
 */

import { describe, expect, it } from "bun:test";
import { join } from "node:path";
import { CLI_BIN, createCorpusTracker } from "./issue-corpus-harness";

const OUTPUT = join(import.meta.dir, "src", "output.ts");

/**
 * Runs `bun argv` with its stdout on a shell pipe that waits before reading, as `| (sleep; wc)`
 * does. A pipe from Bun.spawn is drained as it fills and does not lose the tail.
 */
const slowRead = async (
	argv: string[],
	options: { cwd?: string; env?: Record<string, string | undefined> } = {},
) => {
	const proc = Bun.spawn(
		[
			"sh",
			"-c",
			'{ "$@"; echo "exit $?" >&2; } | { sleep 0.3; cat; }',
			"sh",
			process.execPath,
			...argv,
		],
		{ ...options, stdout: "pipe", stderr: "pipe" },
	);
	const [out, stderr] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	return { out, stderr: stderr.trim() };
};

describe("concise output on a slow pipe", () => {
	it("delivers whole pages of the real list", async () => {
		const seeded = await createCorpusTracker({ synthetic: true });
		expect(seeded.ok).toBe(true);
		if (!seeded.ok) return;
		const tracker = seeded.value;
		const read = (limit: string) =>
			slowRead(
				[
					CLI_BIN,
					"list",
					"--all",
					"--format",
					"concise",
					"--limit",
					limit,
					"--json",
				],
				{ cwd: tracker.cwd, env: tracker.env },
			);
		// The fast reader is the reference: the same command, read as it is written.
		for (const limit of ["8", "100"]) {
			const expected = await tracker.run(
				"list",
				"--all",
				"--format",
				"concise",
				"--limit",
				limit,
				"--json",
			);
			const piped = await read(limit);
			expect(piped.stderr).toBe("exit 0");
			// The cursor carries its own read time, which keeps its length but not its bytes.
			expect(piped.out.length).toBe(expected.out.length);
			expect(JSON.parse(piped.out).items).toEqual(
				JSON.parse(expected.out).items,
			);
			expect(piped.out.length).toBeGreaterThan(limit === "8" ? 1536 : 8 * 1024);
		}
	}, 60_000);

	it("exits 0 quietly when the reader stops early", async () => {
		const seeded = await createCorpusTracker({ synthetic: true });
		expect(seeded.ok).toBe(true);
		if (!seeded.ok) return;
		const tracker = seeded.value;
		const proc = Bun.spawn(
			[
				"sh",
				"-c",
				'{ "$@"; echo "exit $?" >&2; } | head -c 20',
				"sh",
				process.execPath,
				CLI_BIN,
				"list",
				"--all",
				"--format",
				"concise",
				"--limit",
				"100",
				"--json",
			],
			{ cwd: tracker.cwd, env: tracker.env, stdout: "pipe", stderr: "pipe" },
		);
		const [out, stderr] = await Promise.all([
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
			proc.exited,
		]);
		expect(out.length).toBe(20);
		expect(stderr.trim()).toBe("exit 0");
	}, 60_000);

	// A concise page is bounded under 64 KiB, and run from source the list above loses its tail
	// only some of the time (the compiled binary nearly always did). print followed by the entry's
	// process.exit loses it every time, so it carries both sizes. The child builds the payload
	// from the same function: inlined, the large one exceeds Linux's 128 KiB cap on one argument.
	const payload = (count: number) => ({
		items: Array.from({ length: count }, (_, i) => `item-${i}`.padEnd(40, "x")),
	});
	for (const count of [50, 4000])
		it(`delivers a ${count}-item compact payload whole`, async () => {
			const json = payload(count);
			const script = `import { print } from ${JSON.stringify(OUTPUT)};
await print({ exitCode: 0, json: (${payload.toString()})(${count}), text: "", compact: true }, true);
process.exit(0);`;
			expect(script.length).toBeLessThan(4096);
			const piped = await slowRead(["-e", script]);
			const expected = JSON.stringify(json);
			expect(expected.length).toBeGreaterThan(count === 50 ? 2048 : 64 * 1024);
			expect(piped.stderr).toBe("exit 0");
			expect(piped.out.length).toBe(expected.length);
			expect(JSON.parse(piped.out)).toEqual(json);
		}, 30_000);
});
