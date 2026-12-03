/** @jsxImportSource @opentui/react */
import { expect, test } from "bun:test";
import type { Thread } from "@kabane/core";
import type { ActivityCard, TriggerDescriptor } from "@kabane/extension";
import { type CapturedSpan, type RGBA, TextAttributes } from "@opentui/core";
import { BoardActivity } from "./activity";
import {
	activityStrip,
	Board,
	cardBadge,
	EMPTY_HINTS,
	headerFilters,
	heldColumns,
	markedLabel,
	moreBadge,
	rowMeta,
	rowStyle,
	shortIdIndex,
} from "./board";
import { CopilotLog } from "./copilot-log";
import type { BoardData } from "./data";
import { BoardDecisions } from "./decisions";
import { Keymap } from "./keymap";
import type { BoardNav } from "./nav";
import {
	DispatchOverlay,
	HelpSheet,
	overlayRowStyle,
	sheetLines,
	sheetLineWidth,
} from "./overlay";
import { Fixtures } from "./stories/fixtures";
import { renderTest } from "./testing";
import { Theme } from "./theme";

const { task, section } = Fixtures;

const sleep = (ms: number): Promise<void> =>
	new Promise((resolve) => setTimeout(resolve, ms));

const pumpUntil = async (
	renderOnce: () => Promise<void>,
	captureCharFrame: () => string,
	predicate: (frame: string) => boolean,
): Promise<string> => {
	let frame = "";
	for (let pass = 0; pass < 40; pass++) {
		await renderOnce();
		frame = captureCharFrame();
		if (predicate(frame)) break;
		await sleep(20);
	}
	return frame;
};

const fixture: BoardData.BoardSection[] = [
	section("next", [{ task: task(), children: [] }]),
];

test("Board renders a section header and a row's shortId, title, and kind", async () => {
	const { renderOnce, captureCharFrame, destroy } = await renderTest(
		<Board
			sections={fixture}
			expanded={new Set()}
			selectedId={null}
			scopeLabel="acme/widget"
		/>,
		{ width: 120, height: 20 },
	);
	try {
		const frame = await pumpUntil(renderOnce, captureCharFrame, (f) =>
			f.includes("MILL-42"),
		);
		expect(frame).toContain("MILL-42");
		expect(frame).toContain("Wire the board");
		// Section header: lowercased label · count.
		expect(frame).toContain("next · 1");
		expect(frame).toContain("· issue");
	} finally {
		destroy();
	}
});

test("Board names a thread's kind on its row by the declared label, and by the stored name without one", async () => {
	const rows = [
		{
			task: task({
				id: "s",
				shortId: "MILL-7",
				title: "Error rate doubled",
				kind: "signal",
				state: undefined,
			}),
			children: [],
			kindLabel: "Monitor signal",
		},
		{
			task: task({
				id: "v",
				shortId: "MILL-8",
				title: "Vendor page",
				kind: "vendor.alert",
				state: undefined,
			}),
			children: [],
		},
	];
	const { renderOnce, captureCharFrame, destroy } = await renderTest(
		<Board
			sections={[{ state: "stateless", label: "Threads", rows }]}
			expanded={new Set()}
			selectedId={null}
			scopeLabel="acme"
		/>,
		{ width: 80, height: 10 },
	);
	try {
		const frame = await pumpUntil(renderOnce, captureCharFrame, (f) =>
			f.includes("MILL-8"),
		);
		expect(frame).toContain("Error rate doubled · monitor signal");
		expect(frame).toContain("Vendor page · vendor.alert");
	} finally {
		destroy();
	}
});

// A list that asks for every row it has must not squeeze the header out: OpenTUI's later releases
// stop drawing a node shrunk to no rows.
test("Board keeps its header line when the list outgrows the screen", async () => {
	const rows = Array.from({ length: 40 }, (_, i) => ({
		task: task({
			id: `01H0000000000000000000${String(i).padStart(4, "0")}`,
			shortId: `MILL-${i + 1}`,
		}),
		children: [],
	}));
	const { renderOnce, captureCharFrame, destroy } = await renderTest(
		<Board
			sections={[section("next", rows)]}
			expanded={new Set()}
			selectedId={null}
			scopeLabel="acme/widget"
		/>,
		{ width: 80, height: 10 },
	);
	try {
		const frame = await pumpUntil(renderOnce, captureCharFrame, (f) =>
			f.includes("MILL-1 "),
		);
		expect(frame.split("\n")[0]).toContain("kabane · acme/widget");
	} finally {
		destroy();
	}
});

test("Board expands a parent's subtasks under it with a caret, indented and showing their own state", async () => {
	const parent = task({ id: "p", shortId: "MILL-1", title: "parent task" });
	const child = task({
		id: "c",
		shortId: "MILL-2",
		title: "child task",
		state: "done",
		parentTaskId: "p",
	});
	const sections = [section("next", [{ task: parent, children: [child] }])];
	const { renderOnce, captureCharFrame, destroy } = await renderTest(
		<Board sections={sections} expanded={new Set(["p"])} selectedId="p" />,
		{ width: 120, height: 20 },
	);
	try {
		const frame = await pumpUntil(renderOnce, captureCharFrame, (f) =>
			f.includes("MILL-2"),
		);
		// Expanded caret on the parent, child visible with its own (differing) state.
		expect(frame).toContain("▾");
		expect(frame).toContain("MILL-2");
		expect(frame).toContain("child task");
		expect(frame).toContain("· done");
	} finally {
		destroy();
	}
});

test("Board shows a collapsed caret for a parent whose subtasks are hidden", async () => {
	const parent = task({ id: "p", shortId: "MILL-1", title: "parent task" });
	const child = task({ id: "c", shortId: "MILL-2", parentTaskId: "p" });
	const sections = [section("next", [{ task: parent, children: [child] }])];
	const { renderOnce, captureCharFrame, destroy } = await renderTest(
		<Board sections={sections} expanded={new Set()} selectedId="p" />,
		{ width: 120, height: 20 },
	);
	try {
		const frame = await pumpUntil(renderOnce, captureCharFrame, (f) =>
			f.includes("MILL-1"),
		);
		expect(frame).toContain("▸");
		// The collapsed child is not rendered.
		expect(frame).not.toContain("MILL-2");
	} finally {
		destroy();
	}
});

// Small-screen fix: one truncated line per row, never a wrap into a second line.
test("Board truncates long titles to a single line at a narrow (60-col) width", async () => {
	const longTitle =
		"This is a really long task title that must not wrap onto a second line at sixty columns";
	const sections = [
		section("next", [{ task: task({ title: longTitle }), children: [] }]),
	];
	const { renderOnce, captureCharFrame, destroy } = await renderTest(
		<Board sections={sections} expanded={new Set()} selectedId={null} />,
		{ width: 60, height: 20 },
	);
	try {
		const frame = await pumpUntil(renderOnce, captureCharFrame, (f) =>
			f.includes("MILL-42"),
		);
		// The full title never renders; it is cut with an ellipsis.
		expect(frame).not.toContain(longTitle);
		expect(frame).toContain("…");
		// No rendered line exceeds the frame width — proof there is no wrap.
		const widest = Math.max(...frame.split("\n").map((line) => line.length));
		expect(widest).toBeLessThanOrEqual(60);
	} finally {
		destroy();
	}
});

// The JJAK-1017 regression guard: INVERSE on unset colors rendered the selected card as invisible
// white-on-white. captureSpans reads the styled cells, so we can prove the selected row's title sits on
// the explicit dark highlight with a distinct fg — the caret is NOT the selection marker anymore.
test("Board renders the selected row's title on the highlight background, not invisible INVERSE", async () => {
	const { renderOnce, captureCharFrame, captureSpans, destroy } =
		await renderTest(
			<Board
				sections={fixture}
				expanded={new Set()}
				selectedId={fixture[0]?.rows[0]?.task.id ?? null}
			/>,
			{ width: 120, height: 20 },
		);
	try {
		await pumpUntil(renderOnce, captureCharFrame, (f) =>
			f.includes("Wire the board"),
		);
		const spans = captureSpans().lines.flatMap((line) => line.spans);
		const titleSpan = spans.find((s) => s.text.includes("Wire the board"));
		expect(titleSpan).toBeDefined();
		expect(titleSpan?.bg.toInts().slice(0, 3)).toEqual([0x2f, 0x2f, 0x2f]);
		expect(titleSpan?.fg.toInts().slice(0, 3)).not.toEqual([0x2f, 0x2f, 0x2f]);
	} finally {
		destroy();
	}
});

// OpenTUI draws an unset foreground as explicit white, which vanishes on a light terminal. An idle
// title carries no meaning of its own, so it must be the terminal's own foreground (SGR 39).
test("Board draws an idle row's title in the terminal's own foreground, not white", async () => {
	const { renderOnce, captureCharFrame, captureSpans, destroy } =
		await renderTest(
			<Board sections={fixture} expanded={new Set()} selectedId={null} />,
			{ width: 120, height: 20 },
		);
	try {
		await pumpUntil(renderOnce, captureCharFrame, (f) =>
			f.includes("Wire the board"),
		);
		const spans = captureSpans().lines.flatMap((line) => line.spans);
		const titleSpan = spans.find((s) => s.text.includes("Wire the board"));
		expect(titleSpan?.fg.intent).toBe("default");
	} finally {
		destroy();
	}
});

// Two rows in different sections so search frames can prove non-matching rows AND their emptied
// sections disappear.
const searchFixture: BoardData.BoardSection[] = [
	section("next", [
		{
			task: task({ id: "a", shortId: "MILL-10", title: "auth login flow" }),
			children: [],
		},
	]),
	section("in_progress", [
		{
			task: task({
				id: "b",
				shortId: "MILL-11",
				title: "board polish",
				state: "in_progress",
			}),
			children: [],
		},
	]),
];

test("Board in search-typing mode shows the `/ query▌` footer line and live-filters rows", async () => {
	const { renderOnce, captureCharFrame, destroy } = await renderTest(
		<Board
			sections={searchFixture}
			expanded={new Set()}
			selectedId="a"
			search={{ mode: "typing", query: "auth" }}
		/>,
		{ width: 120, height: 20 },
	);
	try {
		const frame = await pumpUntil(renderOnce, captureCharFrame, (f) =>
			f.includes("/auth▌"),
		);
		expect(frame).toContain("/auth▌");
		// Matching row visible, non-matching row and its section header gone.
		expect(frame).toContain("MILL-10");
		expect(frame).not.toContain("MILL-11");
		expect(frame).not.toContain("in progress");
	} finally {
		destroy();
	}
});

test("Board with a committed filter shows the match-count summary and only matching rows", async () => {
	const { renderOnce, captureCharFrame, destroy } = await renderTest(
		<Board
			sections={searchFixture}
			expanded={new Set()}
			selectedId="a"
			search={{ mode: "committed", query: "auth" }}
		/>,
		{ width: 120, height: 20 },
	);
	try {
		const frame = await pumpUntil(renderOnce, captureCharFrame, (f) =>
			f.includes("esc clear"),
		);
		expect(frame).toContain("/auth · 1 match  esc clear · ? help");
		expect(frame).toContain("MILL-10");
		expect(frame).not.toContain("MILL-11");
	} finally {
		destroy();
	}
});

test("Board renders a muted `no matches` state when the query matches nothing", async () => {
	const { renderOnce, captureCharFrame, destroy } = await renderTest(
		<Board
			sections={searchFixture}
			expanded={new Set()}
			selectedId={null}
			search={{ mode: "typing", query: "zzz" }}
		/>,
		{ width: 120, height: 20 },
	);
	try {
		const frame = await pumpUntil(renderOnce, captureCharFrame, (f) =>
			f.includes("no matches"),
		);
		expect(frame).toContain("no matches");
		expect(frame).toContain("/zzz▌");
		expect(frame).not.toContain("MILL-10");
		expect(frame).not.toContain("MILL-11");
	} finally {
		destroy();
	}
});

// --- In-flight badges (JJAK-1027) ---

// A "loop" card as a host would project it: keyed by the issue shortId, phase + iteration first.
const activeLoop = (over: Partial<ActivityCard> = {}): ActivityCard => ({
	id: `loop-${over.taskShortId ?? "MILL-42"}`,
	kind: "loops",
	label: "loop",
	status: "running",
	taskShortId: "MILL-42",
	startedAt: new Date().toISOString(),
	detail: ["implement 3"],
	...over,
});

const question = (taskId: string): BoardActivity.AwaitingQuestion => ({
	taskId,
	cardId: "loop:r1",
	id: "q1",
	question: "Which auth flow?",
	taskShortId: "MILL-1",
	choices: [],
	multiSelect: false,
	allowFreeform: true,
	agent: "claude",
	askedAt: "2026-10-10T00:00:00.000Z",
});

const activityWith = (
	cards: ActivityCard[] = [],
	questions: BoardActivity.AwaitingQuestion[] = [],
): BoardActivity.ActivityMap => {
	const map = BoardActivity.indexCards(cards);
	for (const q of questions) {
		if (!q.taskId) continue;
		map.questionsByTaskId.set(q.taskId, [
			...(map.questionsByTaskId.get(q.taskId) ?? []),
			q,
		]);
	}
	return map;
};

test("Board appends a loop badge to a row with an active loop and shows the header strip counts", async () => {
	const activity = activityWith(
		[activeLoop()],
		[question(fixture[0]?.rows[0]?.task.id ?? "")],
	);
	const { renderOnce, captureCharFrame, destroy } = await renderTest(
		<Board
			sections={fixture}
			expanded={new Set()}
			selectedId={null}
			activity={activity}
		/>,
		{ width: 120, height: 20 },
	);
	try {
		const frame = await pumpUntil(renderOnce, captureCharFrame, (f) =>
			f.includes("loop · implement 3"),
		);
		expect(frame).toContain("loop · implement 3");
		expect(frame).toContain("· ? input");
		// Header strip: counts on the right of the header line, only when non-zero.
		expect(frame).toContain("1 loop · 1 input");
	} finally {
		destroy();
	}
});

test("Board shows the paused badge without a spinner glyph and no header strip when idle", async () => {
	const activity = activityWith([activeLoop({ status: "paused" })]);
	const { renderOnce, captureCharFrame, destroy } = await renderTest(
		<Board
			sections={fixture}
			expanded={new Set()}
			selectedId={null}
			activity={activity}
		/>,
		{ width: 120, height: 20 },
	);
	try {
		const frame = await pumpUntil(renderOnce, captureCharFrame, (f) =>
			f.includes("loop · paused"),
		);
		expect(frame).toContain("⏸ loop · paused");
		expect(frame).toContain("1 loop");
	} finally {
		destroy();
	}
});

test("Board with no activity renders no strip and no badges (quiet by default)", async () => {
	const { renderOnce, captureCharFrame, destroy } = await renderTest(
		<Board
			sections={fixture}
			expanded={new Set()}
			selectedId={null}
			activity={BoardActivity.emptyActivity()}
		/>,
		{ width: 120, height: 20 },
	);
	try {
		const frame = await pumpUntil(renderOnce, captureCharFrame, (f) =>
			f.includes("MILL-42"),
		);
		expect(frame).not.toContain("loop");
		expect(frame).not.toContain("input");
	} finally {
		destroy();
	}
});

// A badged row must still fit the frame — badge width counts against the title truncation.
test("Board keeps a badged row on a single line at a narrow (60-col) width", async () => {
	const longTitle =
		"This badged task has a really long title that must truncate instead of wrapping";
	const sections = [
		section("next", [{ task: task({ title: longTitle }), children: [] }]),
	];
	const activity = activityWith(
		[activeLoop()],
		[question(sections[0]?.rows[0]?.task.id ?? "")],
	);
	const { renderOnce, captureCharFrame, destroy } = await renderTest(
		<Board
			sections={sections}
			expanded={new Set()}
			selectedId={null}
			activity={activity}
		/>,
		{ width: 60, height: 20 },
	);
	try {
		const frame = await pumpUntil(renderOnce, captureCharFrame, (f) =>
			f.includes("? input"),
		);
		expect(frame).toContain("? input");
		expect(frame).toContain("…");
		const widest = Math.max(...frame.split("\n").map((line) => line.length));
		expect(widest).toBeLessThanOrEqual(60);
	} finally {
		destroy();
	}
});

// A card's label and detail alone can outrun forty columns (JCAB-623). Asserting on line widths is
// not enough: a wrapped row splits into two lines that each fit, so the rows must stay adjacent.
test("Board cuts a row's badge with … once its title is at its floor, so the row stays one line at forty columns", async () => {
	const rows = ["JREP-1", "JREP-2", "JREP-3"].map((shortId) => ({
		task: task({ id: shortId, shortId, title: "Probe the badge at forty" }),
		children: [],
	}));
	const busy = (
		taskShortId: string,
		over: Partial<ActivityCard>,
	): ActivityCard =>
		activeLoop({ id: taskShortId, taskShortId, label: "busy", ...over });
	const activity = activityWith([
		busy("JREP-1", { status: "unreported", detail: ["live"] }),
		busy("JREP-2", { status: "paused", detail: ["live"] }),
		busy("JREP-3", { status: "running", detail: [] }),
	]);
	const { renderOnce, captureCharFrame, destroy } = await renderTest(
		<Board
			sections={[section("next", rows)]}
			expanded={new Set()}
			selectedId={null}
			activity={activity}
		/>,
		{ width: 40, height: 16 },
	);
	try {
		const frame = await pumpUntil(renderOnce, captureCharFrame, (f) =>
			f.includes("JREP-3"),
		);
		const lines = frame.split("\n");
		const at = lines.findIndex((line) => line.includes("JREP-1"));
		expect(lines[at + 1]).toContain("JREP-2");
		expect(lines[at + 2]).toContain("JREP-3");
		expect(lines[at]?.trimEnd()).toEndWith("… · issue · ◌ busy · no…");
		expect(lines[at + 1]?.trimEnd()).toEndWith("… · issue · ⏸ busy · pau…");
		expect(lines[at + 2]?.trimEnd()).toEndWith("… · issue · ● busy · run…");
	} finally {
		destroy();
	}
});

// A subtask row's caret, id and state leave a badge no room beside a checklist: it goes whole,
// since a lone `…` would read as part of the state.
test("Board drops a badge with no room left rather than glue a lone … to the row's state", async () => {
	const parent = task({ id: "p", shortId: "JCAB-600", title: "Parent" });
	const child = task({
		id: "c",
		shortId: "JCAB-623",
		title: "Child row title",
		parentTaskId: "p",
		state: "in_progress",
	});
	const after = task({ id: "z", shortId: "JCAB-700", title: "After" });
	const { renderOnce, captureCharFrame, destroy } = await renderTest(
		<Board
			sections={[
				section("in_progress", [
					{ task: parent, children: [child] },
					{ task: after, children: [] },
				]),
			]}
			expanded={new Set(["p"])}
			selectedId={null}
			activity={activityWith([activeLoop({ taskShortId: "JCAB-623" })])}
			progress={new Map([["c", { done: 2, total: 5 }]])}
		/>,
		{ width: 40, height: 12 },
	);
	try {
		const frame = await pumpUntil(renderOnce, captureCharFrame, (f) =>
			f.includes("2/5"),
		);
		const lines = frame.split("\n");
		const at = lines.findIndex((line) => line.includes("JCAB-623"));
		expect(lines[at + 1]).toContain("JCAB-700");
		expect(lines[at]?.trimEnd()).toEndWith("… · in progress · 2/5");
	} finally {
		destroy();
	}
});

test("Board counts a row's checklist beside its decisions, in the done hue once every item is ticked", async () => {
	const sections = [
		section("next", [
			{
				task: task({
					id: "a",
					shortId: "JREP-1",
					title: "A long title that the badges cut short at forty",
				}),
				children: [],
			},
			{
				task: task({ id: "b", shortId: "JREP-2", title: "Done" }),
				children: [],
			},
			{
				task: task({ id: "c", shortId: "JREP-3", title: "None" }),
				children: [],
			},
		]),
	];
	const { renderOnce, captureCharFrame, captureSpans, destroy } =
		await renderTest(
			<Board
				sections={sections}
				expanded={new Set()}
				selectedId={null}
				decisions={{ ...BoardDecisions.NONE, counts: new Map([["a", 2]]) }}
				progress={
					new Map([
						["a", { done: 2, total: 5 }],
						["b", { done: 3, total: 3 }],
					])
				}
			/>,
			{ width: 40, height: 20 },
		);
	try {
		const frame = await pumpUntil(renderOnce, captureCharFrame, (f) =>
			f.includes("3/3"),
		);
		const row = (id: string) =>
			frame.split("\n").find((line) => line.includes(id)) ?? "";
		expect(row("JREP-1").trimEnd().endsWith("· 2/5 · ?2")).toBe(true);
		expect(row("JREP-1")).toContain("…");
		expect(row("JREP-2")).toContain("· 3/3");
		expect(row("JREP-3")).not.toContain("/");
		for (const line of frame.split("\n"))
			expect(line.trimEnd().length).toBeLessThanOrEqual(40);
		const spans = captureSpans().lines.flatMap((line) => line.spans);
		const hue = (text: string) =>
			spans
				.find((s) => s.text === text)
				?.fg.toInts()
				.slice(0, 3);
		expect(hue(" · 3/3")).toEqual([0x22, 0xc5, 0x5e]);
		expect(hue(" · 2/5")).not.toEqual([0x22, 0xc5, 0x5e]);
	} finally {
		destroy();
	}
});

// Pure badge/strip contracts — no renderer needed.
test("cardBadge renders running/paused/stale variants with a constant-width glyph, a still or stale one muted", () => {
	expect(cardBadge(activeLoop(), "⠹")).toEqual({
		text: " · ⠹ loop · implement 3",
		muted: false,
	});
	expect(cardBadge(activeLoop({ status: "paused" }), "⠹")).toEqual({
		text: " · ⏸ loop · paused · implement 3",
		muted: true,
	});
	// A paused card with no detail stops at `paused`.
	expect(
		cardBadge(activeLoop({ status: "paused", detail: [] }), "⠹").text,
	).toBe(" · ⏸ loop · paused");
	expect(cardBadge(activeLoop({ status: "unreported" }), "⠹")).toEqual({
		text: " · ◌ loop · no status reported · implement 3",
		muted: true,
	});
	// Stale running: static idle glyph (no animation frame) and muted color.
	const stale = cardBadge(activeLoop({ stale: true }), "⠹");
	expect(stale.muted).toBe(true);
	expect(stale.text).toContain("⠋ loop · implement 3");
	// No detail yet — falls back to the status word.
	expect(
		cardBadge(activeLoop({ status: "pending", detail: [] }), "⠹").text,
	).toBe(" · ⠋ loop · pending");
	// Extra in-flight cards collapse to a count.
	expect(moreBadge(0, "⠹")).toBe("");
	expect(moreBadge(2, "⠹")).toBe(" · ⠹ +2");
});

test("activityStrip counts cards by kind (singular for one), omits zero parts, and is empty when idle", () => {
	expect(activityStrip(BoardActivity.emptyActivity(), "⠹")).toBe("");
	expect(activityStrip(activityWith([activeLoop()]), "⠹")).toBe(" · ⠹ 1 loop");
	expect(
		activityStrip(
			activityWith(
				[
					activeLoop(),
					activeLoop({ taskShortId: "MILL-43" }),
					activeLoop({ id: "r1", kind: "runs", label: "scout", taskId: "t9" }),
					activeLoop({ id: "r2", kind: "runs", status: "completed" }),
					// In flight with no status reported: counted, though it draws no spinner.
					activeLoop({ id: "r3", kind: "runs", status: "unreported" }),
				],
				[question("t1")],
			),
			"⠹",
		),
	).toBe(" · ⠹ 2 loops · 2 runs · 1 input");
	expect(activityStrip(activityWith([], [question("t1")]), "⠹")).toBe(
		" · 1 input",
	);
});

test("activityStrip leaves the copilot's running turn to the copilot pane", () => {
	const turn = activeLoop({ id: CopilotLog.CARD_ID, kind: "copilot" });
	expect(activityStrip(activityWith([turn]), "⠹")).toBe("");
	expect(activityStrip(activityWith([turn, activeLoop()]), "⠹")).toBe(
		" · ⠹ 1 loop",
	);
});

test("rowStyle pairs an explicit bg with explicit fg on every selected cell and never emits INVERSE", () => {
	const selected = rowStyle(true, "#eab308", Theme.DARK);
	expect(selected.bg).toBeDefined();
	expect(selected.idFg).toBeDefined();
	// The title cell is the one that was invisible under INVERSE — it must carry an explicit fg.
	expect(selected.titleFg).toBeDefined();
	expect(selected.metaFg).toBeDefined();
	expect(selected.caretFg).toBeDefined();
	// Selection is colors only — no attributes field means TextAttributes.INVERSE can never be set.
	expect(selected).not.toHaveProperty("attributes");

	const idle = rowStyle(false, "#eab308", Theme.DARK);
	expect(idle.bg).toBeUndefined();
	expect(idle.idFg).toBe("#eab308");
	// The terminal's own foreground, not an unset one: OpenTUI draws unset as white.
	expect(idle.titleFg).toBe(Theme.DARK.defaultFg);
});

test("DispatchOverlay renders the title, the numbered host triggers, the preview, and the hint row", async () => {
	const triggers: TriggerDescriptor[] = [
		{
			id: "claude",
			label: "claude",
			description: "interactive session",
			source: "host",
			inputs: {},
			satisfiable: true,
		},
		{
			id: "scout",
			label: "scout",
			description: "recon recipe",
			source: "builtin",
			inputs: { depth: { type: "number", required: false, default: 2 } },
			satisfiable: true,
		},
		{
			id: "custom",
			label: "custom",
			description: "needs a field",
			inputs: { field: { type: "string", required: true } },
			satisfiable: false,
			hint: "run via: kabane dispatch custom -i …",
		},
	];
	const { renderOnce, captureCharFrame, destroy } = await renderTest(
		<DispatchOverlay
			shortId="MILL-42"
			overlay={{ taskId: "test", triggers, selected: 2, loading: false }}
		/>,
		{ width: 90, height: 24 },
	);
	try {
		const frame = await pumpUntil(renderOnce, captureCharFrame, (f) =>
			f.includes("dispatch MILL-42"),
		);
		expect(frame).toContain("dispatch MILL-42");
		expect(frame).toContain("1 claude");
		expect(frame).toContain("2 scout");
		expect(frame).toContain("3 custom");
		expect(frame).toContain("builtin");
		// Preview of the selected (unsatisfiable) trigger: description, inputs, hint.
		expect(frame).toContain("needs a field");
		expect(frame).toContain("field: string (required)");
		expect(frame).toContain("run via: kabane dispatch custom -i …");
		expect(frame).toContain("enter run · esc close");
	} finally {
		destroy();
	}
});

test("DispatchOverlay shows the loading and empty states", async () => {
	const loading = await renderTest(
		<DispatchOverlay
			shortId="MILL-42"
			overlay={{ taskId: "test", triggers: [], selected: 0, loading: true }}
		/>,
		{ width: 80, height: 20 },
	);
	try {
		const frame = await pumpUntil(
			loading.renderOnce,
			loading.captureCharFrame,
			(f) => f.includes("loading triggers"),
		);
		expect(frame).toContain("loading triggers…");
	} finally {
		loading.destroy();
	}
	const empty = await renderTest(
		<DispatchOverlay
			shortId="MILL-42"
			overlay={{ taskId: "test", triggers: [], selected: 0, loading: false }}
		/>,
		{ width: 80, height: 20 },
	);
	try {
		const frame = await pumpUntil(
			empty.renderOnce,
			empty.captureCharFrame,
			(f) => f.includes("nothing to dispatch"),
		);
		expect(frame).toContain("nothing to dispatch to");
	} finally {
		empty.destroy();
	}
});

test("overlayRowStyle: selection pairs the board's explicit bg+fg (never INVERSE); idle rows keep the backdrop bg", () => {
	const selected = overlayRowStyle(true, Theme.DARK);
	expect(selected.bg).toBe(Theme.DARK.surface.selected);
	expect(selected.fg).toBe(Theme.DARK.text);
	expect(selected).not.toHaveProperty("attributes");

	const idle = overlayRowStyle(false, Theme.DARK);
	expect(idle.bg).toBeDefined();
	expect(idle.bg).not.toBe(Theme.DARK.surface.selected);
	expect(idle.fg).toBeDefined();
});

test("the ? sheet lists the view's own keys under its name, then the ones that work everywhere", async () => {
	const { renderOnce, captureCharFrame, destroy } = await renderTest(
		<HelpSheet context="detail" situation={{ linked: false }} />,
		{ width: 120, height: 40 },
	);
	try {
		const frame = await pumpUntil(renderOnce, captureCharFrame, (f) =>
			f.includes("everywhere"),
		);
		const rows = frame.split("\n");
		const at = (text: string): number =>
			rows.findIndex((row) => row.includes(text));
		expect(at("detail")).toBeGreaterThanOrEqual(0);
		expect(at("detail")).toBeLessThan(at("everywhere"));
		// Every detail key reads once, and none of the board's own rows leak in.
		for (const binding of Keymap.CONTEXTS.detail.bindings)
			expect({
				label: binding.label,
				rows: rows.filter(
					(row) =>
						row.trimStart().startsWith(binding.key) &&
						row.includes(binding.label),
				).length,
			}).toEqual({ label: binding.label, rows: 1 });
		expect(frame).not.toContain("fold subtasks");
		expect(frame).toMatch(/A : +copilot: config & help/);
		// Short enough for the pane, so the sheet's own row only says how to close it.
		expect(frame).toContain("? esc close");
		expect(frame).not.toContain("j/k scroll ·");
	} finally {
		destroy();
	}
});

// Forty columns less the sheet's padding on either side and the scrollbar it shows once it scrolls,
// which it does at forty by twenty-four.
const SHEET_ROOM_AT_FORTY = 40 - 2 - 1;

test("every ? sheet row reads whole at forty columns, beside the sheet's scrollbar", () => {
	for (const context of ["board", "detail", "transcript", "cardTab"] as const)
		for (const line of sheetLines(Keymap.sheet(context)))
			expect({
				context,
				line,
				fits: sheetLineWidth(line) <= SHEET_ROOM_AT_FORTY,
			}).toEqual({
				context,
				line,
				fits: true,
			});
});

test("Board footer hints only the keys that do something: the row keys wait for a selected row", async () => {
	const empty = await renderTest(
		<Board sections={[]} expanded={new Set()} selectedId={null} />,
		{ width: 100, height: 12 },
	);
	try {
		const frame = await pumpUntil(
			empty.renderOnce,
			empty.captureCharFrame,
			(f) => f.includes("? help"),
		);
		expect(frame).toContain("/ search · ? help");
		expect(frame).not.toContain("d done");
	} finally {
		empty.destroy();
	}
	const rows = [
		section("next", [
			{
				task: task({ id: "a", shortId: "MILL-1", title: "one" }),
				children: [],
			},
		]),
	];
	const selected = await renderTest(
		<Board sections={rows} expanded={new Set()} selectedId="a" />,
		{ width: 100, height: 12 },
	);
	try {
		const frame = await pumpUntil(
			selected.renderOnce,
			selected.captureCharFrame,
			(f) => f.includes("? help"),
		);
		expect(frame).toContain(
			"/ search · d done · v review · m mark · y copy brief · ? help",
		);
		// The vim-obvious ones live in the `?` sheet, not the footer.
		expect(frame).not.toContain("space fold");
		expect(frame).not.toContain("enter open");
	} finally {
		selected.destroy();
	}
});

test("Board footer at forty columns drops whole hints from the end and keeps `? help`", async () => {
	const rows = [
		section("next", [
			{
				task: task({ id: "a", shortId: "MILL-1", title: "one" }),
				children: [],
			},
		]),
	];
	const { renderOnce, captureCharFrame, destroy } = await renderTest(
		<Board sections={rows} expanded={new Set()} selectedId="a" />,
		{ width: 40, height: 12 },
	);
	try {
		const frame = await pumpUntil(renderOnce, captureCharFrame, (f) =>
			f.includes("? help"),
		);
		const footer = frame.split("\n").find((row) => row.includes("? help"));
		expect(footer?.trimEnd()).toBe("/ search · d done · v review · ? help");
		expect(frame).not.toContain("…");
	} finally {
		destroy();
	}
});

const statusFixture: BoardData.BoardSection[] = [
	section("next", [
		{
			task: task({ id: "a", shortId: "MILL-50", title: "open work" }),
			children: [],
		},
	]),
	section("someday", [
		{
			task: task({
				id: "sd",
				shortId: "MILL-52",
				title: "parked idea",
				state: "someday",
			}),
			children: [],
		},
	]),
	section("done", [
		{
			task: task({
				id: "df",
				shortId: "MILL-51",
				title: "shipped unverified",
				state: "done",
				needsReview: true,
			}),
			children: [],
		},
	]),
	section("cancelled", [
		{
			task: task({
				id: "cx",
				shortId: "MILL-53",
				title: "abandoned work",
				state: "cancelled",
			}),
			children: [],
		},
	]),
];

test("Board at the default status shows the unresolved sections — someday included — and hides the archive", async () => {
	const { renderOnce, captureCharFrame, destroy } = await renderTest(
		<Board
			sections={statusFixture}
			expanded={new Set()}
			selectedId="a"
			scopeLabel="acme/widget"
		/>,
		{ width: 120, height: 20 },
	);
	try {
		const frame = await pumpUntil(renderOnce, captureCharFrame, (f) =>
			f.includes("MILL-50"),
		);
		// `open` stays quiet in the header, but it means UNRESOLVED: the parked someday row is on
		// screen, and neither closed section is.
		// Nothing filtered, so the header says only where it is: no `kind: all`, no `status: open`.
		expect(frame).toContain("kabane · acme/widget");
		expect(frame).not.toContain("kind:");
		expect(frame).not.toContain("status:");
		expect(frame).toContain("MILL-52");
		expect(frame).not.toContain("MILL-51");
		expect(frame).not.toContain("MILL-53");
	} finally {
		destroy();
	}
});

test("Board under status done shows the chip and BOTH archive sections with no query typed", async () => {
	const { renderOnce, captureCharFrame, destroy } = await renderTest(
		<Board
			sections={statusFixture}
			expanded={new Set()}
			selectedId="df"
			scopeLabel="acme/widget"
			status="done"
		/>,
		{ width: 120, height: 20 },
	);
	try {
		const frame = await pumpUntil(renderOnce, captureCharFrame, (f) =>
			f.includes("MILL-51"),
		);
		expect(frame).toContain("status: done");
		// done AND cancelled — the closed bucket, not the state name.
		expect(frame).toContain("MILL-51");
		expect(frame).toContain("MILL-53");
		expect(frame).not.toContain("MILL-50");
		expect(frame).not.toContain("MILL-52");
	} finally {
		destroy();
	}
});

test("Board under status review says 'no matches' rather than going blank when nothing is flagged", async () => {
	const unflagged: BoardData.BoardSection[] = [
		section("next", [
			{
				task: task({ id: "a", shortId: "MILL-50", title: "open work" }),
				children: [],
			},
		]),
	];
	const { renderOnce, captureCharFrame, destroy } = await renderTest(
		<Board
			sections={unflagged}
			expanded={new Set()}
			selectedId={null}
			status="review"
		/>,
		{ width: 120, height: 20 },
	);
	try {
		const frame = await pumpUntil(renderOnce, captureCharFrame, (f) =>
			f.includes("no matches"),
		);
		expect(frame).toContain("status: review");
		expect(frame).toContain("no matches");
		expect(frame).not.toContain("MILL-50");
	} finally {
		destroy();
	}
});

test("Board with nothing open and no filter says so, and where the first issue comes from", async () => {
	const { renderOnce, captureCharFrame, destroy } = await renderTest(
		<Board
			sections={[]}
			expanded={new Set()}
			selectedId={null}
			scopeLabel="repo"
		/>,
		{ width: 40, height: 20 },
	);
	try {
		const frame = await pumpUntil(renderOnce, captureCharFrame, (f) =>
			f.includes("nothing open here."),
		);
		// Whole at 40 columns: a hint that wraps splits its sentence across two rows.
		for (const hint of EMPTY_HINTS)
			expect(frame.split("\n").some((row) => row.includes(hint))).toBe(true);
		expect(frame).not.toContain("no matches");
	} finally {
		destroy();
	}
});

test("Board under a kind filter that finds nothing says 'no matches', not that the scope is empty", async () => {
	const { renderOnce, captureCharFrame, destroy } = await renderTest(
		<Board sections={[]} expanded={new Set()} selectedId={null} kind="issue" />,
		{ width: 120, height: 20 },
	);
	try {
		const frame = await pumpUntil(renderOnce, captureCharFrame, (f) =>
			f.includes("no matches"),
		);
		expect(frame).not.toContain("nothing open here.");
	} finally {
		destroy();
	}
});

// JCAB-30. A subtask whose parent never rendered it is promoted to depth 0; without a marker it reads
// as a genuine root item, which is false. These pin the marker, not just the row's presence.
const visibleRow = (
	task: Thread,
	over: Partial<BoardNav.VisibleRow> = {},
): BoardNav.VisibleRow => ({
	task,
	depth: 0,
	parentId: null,
	hasChildren: false,
	expanded: false,
	...over,
});

test("rowMeta marks an orphaned subtask with its parent id, and a root row without one", () => {
	const root = visibleRow(task({ id: "r" }));
	const orphan = visibleRow(task({ id: "o", parentTaskId: "p" }));
	expect(rowMeta(root)).toBe(" · issue");
	expect(rowMeta(orphan, "JCAB-1")).toBe(" · issue · in JCAB-1");
	// The two must not be confusable — that is the whole point of the marker.
	expect(rowMeta(orphan, "JCAB-1")).not.toBe(rowMeta(root));
});

test("rowMeta cuts a long kind label so the title keeps its room", () => {
	const row = visibleRow(task({ id: "r", kind: "signal" }), {
		kindLabel: "A very long declared kind label",
	});
	expect(rowMeta(row)).toBe(" · a very long declare…");
});

test("rowMeta falls back to a bare marker when the parent is not loaded, never guessing why", () => {
	const orphan = visibleRow(task({ id: "o", parentTaskId: "past-the-cap" }));
	expect(rowMeta(orphan)).toBe(" · issue · subtask");
});

test("rowMeta still shows a real subtask its own state, not a parent reference", () => {
	const child = task({ id: "c", state: "waiting", parentTaskId: "p" });
	// depth 1 means it IS rendering under its parent — the relationship is already on screen.
	expect(
		rowMeta(visibleRow(child, { depth: 1, parentId: "p" }), "JCAB-1"),
	).toBe(" · waiting");
});

test("shortIdIndex covers children and tasks in sections the filter is hiding", () => {
	const index = shortIdIndex([
		section("next", [
			{
				task: task({ id: "p", shortId: "JCAB-2" }),
				children: [task({ id: "c", shortId: "JCAB-3" })],
			},
		]),
		// Hidden under the `open` status filter, but still loaded — so still nameable.
		section("done", [
			{ task: task({ id: "d", shortId: "JCAB-1" }), children: [] },
		]),
	]);
	expect(index.get("d")).toBe("JCAB-1");
	expect(index.get("c")).toBe("JCAB-3");
});

test("Board renders an orphaned subtask distinguishably from a genuine top-level row", async () => {
	const sections: BoardData.BoardSection[] = [
		section("next", [
			{
				task: task({ id: "root", shortId: "JCAB-7", title: "A real root" }),
				children: [],
			},
			{
				task: task({
					id: "orph",
					shortId: "JCAB-9",
					title: "Orphaned child",
					parentTaskId: "p",
				}),
				children: [],
			},
		]),
		section("done", [
			{
				task: task({
					id: "p",
					shortId: "JCAB-1",
					title: "The done parent",
					state: "done",
				}),
				children: [],
			},
		]),
	];
	const { renderOnce, captureCharFrame, destroy } = await renderTest(
		<Board sections={sections} expanded={new Set()} selectedId={null} />,
		{ width: 120, height: 20 },
	);
	try {
		const frame = await pumpUntil(renderOnce, captureCharFrame, (f) =>
			f.includes("JCAB-9"),
		);
		// The orphan is visible at all — the bug was that it rendered nowhere.
		expect(frame).toContain("Orphaned child");
		// ...and it names the parent that is not on screen (the done section is filtered out).
		expect(frame).toContain("Orphaned child · issue · in JCAB-1");
		// The genuine root carries no such marker.
		expect(frame).toContain("A real root · issue");
		expect(frame).not.toContain("A real root · issue · in");
	} finally {
		destroy();
	}
});

test("Board draws the mark glyph on a marked row and counts marks in the header", async () => {
	const a = task({ id: "a", shortId: "MILL-1", title: "Marked one" });
	const b = task({ id: "b", shortId: "MILL-2", title: "Plain one" });
	const { renderOnce, captureCharFrame, destroy } = await renderTest(
		<Board
			sections={[
				section("next", [
					{ task: a, children: [] },
					{ task: b, children: [] },
				]),
			]}
			expanded={new Set()}
			selectedId="b"
			marked={new Set(["a"])}
		/>,
		{ width: 100, height: 12 },
	);
	try {
		const frame = await pumpUntil(renderOnce, captureCharFrame, (f) =>
			f.includes("MILL-2"),
		);
		// The mark gutter, held on the unmarked row too; no row is linked, so no link gutter at all.
		expect(frame).toContain("MILL-1  ● Marked one");
		expect(frame).toContain("MILL-2    Plain one");
		expect(frame).toContain("kabane · all scopes · 1 marked");
	} finally {
		destroy();
	}
});

test("markedLabel is quiet at zero", () => {
	expect(markedLabel(0)).toBe("");
	expect(markedLabel(3)).toBe(" · 3 marked");
});

test("Board glyphs the rows the copilot touched, and leaves the rest their full width", async () => {
	const changed = task({ id: "a", shortId: "MILL-1", title: "Agent wrote it" });
	const untouched = task({
		id: "b",
		shortId: "MILL-2",
		title: "Human wrote it",
	});
	const { renderOnce, captureCharFrame, destroy } = await renderTest(
		<Board
			sections={[
				section("next", [
					{ task: changed, children: [] },
					{ task: untouched, children: [] },
				]),
			]}
			expanded={new Set()}
			selectedId="b"
			touched={new Set(["a"])}
		/>,
		{ width: 100, height: 12 },
	);
	try {
		const frame = await pumpUntil(renderOnce, captureCharFrame, (f) =>
			f.includes("MILL-2"),
		);
		expect(frame).toContain("MILL-1  ✦ ai Agent wrote it");
		// Transient, so it holds no column: an untouched title starts where it always did.
		expect(frame).toContain("MILL-2  Human wrote it");
	} finally {
		destroy();
	}
});

test("Board glyphs a row with a linked issue and keeps every title aligned", async () => {
	const linkedTask = task({ id: "a", shortId: "MILL-1", title: "Team work" });
	const plain = task({ id: "b", shortId: "MILL-2", title: "Local work" });
	const { renderOnce, captureCharFrame, destroy } = await renderTest(
		<Board
			sections={[
				section("next", [
					{ task: linkedTask, children: [] },
					{ task: plain, children: [] },
				]),
			]}
			expanded={new Set()}
			selectedId="b"
			linked={new Set(["a"])}
		/>,
		{ width: 100, height: 12 },
	);
	try {
		const frame = await pumpUntil(renderOnce, captureCharFrame, (f) =>
			f.includes("MILL-2"),
		);
		expect(frame).toContain("MILL-1  ◆ Team work");
		// The gutter holds its column on the row without a link, which is what makes the glyphs
		// scannable; nothing is marked, so the mark gutter costs nothing.
		expect(frame).toContain("MILL-2    Local work");
	} finally {
		destroy();
	}
});

// The glyph is a column the title no longer has. If it were missing from `fixed`, a long title would
// be one character too wide and wrap — which is the whole failure mode a 40-column split cares about.
test("Board keeps a linked row on a single line at a narrow (40-col) width", async () => {
	const longTitle =
		"This linked task has a really long title that must truncate rather than wrap at forty columns";
	const sections = [
		section("next", [
			{ task: task({ id: "a", title: longTitle }), children: [] },
		]),
	];
	const { renderOnce, captureCharFrame, destroy } = await renderTest(
		<Board
			sections={sections}
			expanded={new Set()}
			selectedId={null}
			linked={new Set(["a"])}
		/>,
		{ width: 40, height: 20 },
	);
	try {
		const frame = await pumpUntil(renderOnce, captureCharFrame, (f) =>
			f.includes("MILL-42"),
		);
		expect(frame).toContain("◆");
		expect(frame).toContain("…");
		const widest = Math.max(...frame.split("\n").map((line) => line.length));
		expect(widest).toBeLessThanOrEqual(40);
	} finally {
		destroy();
	}
});

test("the footer offers O only while the selected row has a linked issue", async () => {
	const linkedTask = task({ id: "a", shortId: "MILL-1", title: "Team work" });
	const plain = task({ id: "b", shortId: "MILL-2", title: "Local work" });
	const sections = [
		section("next", [
			{ task: linkedTask, children: [] },
			{ task: plain, children: [] },
		]),
	];

	const onLinked = await renderTest(
		<Board
			sections={sections}
			expanded={new Set()}
			selectedId="a"
			linked={new Set(["a"])}
		/>,
		{ width: 100, height: 12 },
	);
	try {
		const frame = await pumpUntil(
			onLinked.renderOnce,
			onLinked.captureCharFrame,
			(f) => f.includes("MILL-2"),
		);
		expect(frame).toContain("O open issue");
	} finally {
		onLinked.destroy();
	}

	const onPlain = await renderTest(
		<Board
			sections={sections}
			expanded={new Set()}
			selectedId="b"
			linked={new Set(["a"])}
		/>,
		{ width: 100, height: 12 },
	);
	try {
		const frame = await pumpUntil(
			onPlain.renderOnce,
			onPlain.captureCharFrame,
			(f) => f.includes("MILL-2"),
		);
		expect(frame).not.toContain("O open issue");
	} finally {
		onPlain.destroy();
	}
});

// A span's color as `#rrggbb`, to compare with the dark ramp the render-only tests get.
const hexOf = (color: RGBA): string =>
	`#${color
		.toInts()
		.slice(0, 3)
		.map((c) => c.toString(16).padStart(2, "0"))
		.join("")}`;

const spansOf = (capture: () => { lines: { spans: CapturedSpan[] }[] }) =>
	capture().lines.flatMap((line) => line.spans);

test("heldColumns holds a gutter only while a visible row puts a glyph in it", () => {
	const rows: BoardNav.VisibleRow[] = [
		{
			task: task({ id: "a" }),
			depth: 0,
			parentId: null,
			hasChildren: false,
			expanded: false,
		},
		{
			task: task({ id: "b" }),
			depth: 0,
			parentId: null,
			hasChildren: false,
			expanded: false,
		},
	];
	expect(heldColumns(rows, new Set(), new Set())).toEqual({
		mark: false,
		link: false,
	});
	expect(heldColumns(rows, new Set(["a"]), new Set(["b"]))).toEqual({
		mark: true,
		link: true,
	});
	// A mark on a row the filter hides holds nothing: the column is for the rows on screen.
	expect(heldColumns(rows, new Set(["gone"]), new Set())).toEqual({
		mark: false,
		link: false,
	});
});

test("headerFilters is quiet unfiltered and names each filter in force", () => {
	expect(headerFilters("all", "open")).toBe("");
	expect(headerFilters("issue", "open")).toBe(" · kind: issue");
	expect(headerFilters("all", "done")).toBe(" · status: done");
	expect(headerFilters("task", "review")).toBe(
		" · kind: task · status: review",
	);
});

test("rowStyle paints a touched row on the raised surface with an explicit fg; selection still wins", () => {
	const touched = rowStyle(false, "#9ca3af", Theme.DARK, true);
	expect(touched.bg).toBe(Theme.DARK.surface.raised);
	expect(touched.titleFg).toBe(Theme.DARK.text);
	expect(touched.idFg).toBe("#9ca3af");
	const both = rowStyle(true, "#9ca3af", Theme.DARK, true);
	expect(both.bg).toBe(Theme.DARK.surface.selected);
});

test("Board shows the kind in the header only while a kind filter is on", async () => {
	const { renderOnce, captureCharFrame, destroy } = await renderTest(
		<Board
			sections={fixture}
			expanded={new Set()}
			selectedId={null}
			scopeLabel="acme/widget"
			kind="issue"
		/>,
		{ width: 120, height: 20 },
	);
	try {
		const frame = await pumpUntil(renderOnce, captureCharFrame, (f) =>
			f.includes("MILL-42"),
		);
		expect(frame).toContain("kabane · acme/widget · kind: issue");
	} finally {
		destroy();
	}
});

test("Board draws a bay's label bold in the terminal's foreground and its count muted", async () => {
	const { renderOnce, captureCharFrame, captureSpans, destroy } =
		await renderTest(
			<Board sections={fixture} expanded={new Set()} selectedId={null} />,
			{ width: 120, height: 20 },
		);
	try {
		await pumpUntil(renderOnce, captureCharFrame, (f) =>
			f.includes("next · 1"),
		);
		const spans = spansOf(captureSpans);
		const label = spans.find((span) => span.text.trim() === "next");
		const count = spans.find((span) => span.text.includes("· 1"));
		expect(label && label.attributes & TextAttributes.BOLD).toBeTruthy();
		expect(label?.fg.intent).toBe("default");
		expect(count && hexOf(count.fg)).toBe(Theme.DARK.muted);
	} finally {
		destroy();
	}
});

test("Board draws in-flight badges in the working hue and keeps the accent for input", async () => {
	const activity = activityWith(
		[activeLoop()],
		[question(fixture[0]?.rows[0]?.task.id ?? "")],
	);
	const { renderOnce, captureCharFrame, captureSpans, destroy } =
		await renderTest(
			<Board
				sections={fixture}
				expanded={new Set()}
				selectedId={null}
				activity={activity}
			/>,
			{ width: 120, height: 20 },
		);
	try {
		await pumpUntil(renderOnce, captureCharFrame, (f) =>
			f.includes("loop · implement 3"),
		);
		const spans = spansOf(captureSpans);
		const badge = spans.find((span) => span.text.includes("loop · implement"));
		const input = spans.find((span) => span.text.includes("? input"));
		expect(badge && hexOf(badge.fg)).toBe(Theme.DARK.working);
		expect(input && hexOf(input.fg)).toBe(Theme.DARK.accent);
	} finally {
		destroy();
	}
});

test("Board footer draws each key in the bar's foreground and its label muted", async () => {
	const { renderOnce, captureCharFrame, captureSpans, destroy } =
		await renderTest(
			<Board sections={[]} expanded={new Set()} selectedId={null} />,
			{ width: 100, height: 12 },
		);
	try {
		await pumpUntil(renderOnce, captureCharFrame, (f) => f.includes("? help"));
		const spans = spansOf(captureSpans);
		// Adjacent cells of one style capture as one span: a label runs on into the separator after it.
		const key = spans.find((span) => span.text === "/");
		const label = spans.find((span) => span.text.startsWith(" search"));
		expect(key && hexOf(key.fg)).toBe(Theme.DARK.text);
		expect(label && hexOf(label.fg)).toBe(Theme.DARK.muted);
	} finally {
		destroy();
	}
});

test("the ? sheet at 40x24: frameless along the bottom, scrollable, and a key that does nothing right now is faint", async () => {
	const { renderOnce, captureCharFrame, captureSpans, destroy } =
		await renderTest(
			<HelpSheet context="board" situation={{ selection: false }} />,
			{ width: 40, height: 24 },
		);
	try {
		const frame = await pumpUntil(renderOnce, captureCharFrame, (f) =>
			f.includes("board"),
		);
		for (const corner of ["┌", "┐", "└", "┘", "│", "─"])
			expect(frame).not.toContain(corner);
		const rows = frame.split("\n");
		// The board's keys run past a 24-row pane, so the sheet says it scrolls; the header row
		// above it stays the view's.
		expect(
			rows.some((row) => row.includes("j/k g/G ⌃d/⌃u scroll · ? esc close")),
		).toBe(true);
		expect(rows[0]?.trim()).toBe("");
		const spans = spansOf(captureSpans);
		const title = spans.find((span) => span.text.trim() === "board");
		expect(title && hexOf(title.bg)).toBe(Theme.DARK.surface.overlay);
		expect(title && title.attributes & TextAttributes.BOLD).toBeTruthy();
		// `d` needs a selected row and there is none: faint, not gone.
		const done = spans.find(
			(span) => span.text.startsWith("d ") && span.text.includes("done"),
		);
		expect(done && hexOf(done.fg)).toBe(Theme.DARK.faint);
		// `/` works with nothing selected: its key reads brighter than its label.
		const search = spans.find((span) => span.text.trim() === "/");
		expect(search && hexOf(search.fg)).toBe(Theme.DARK.text);
	} finally {
		destroy();
	}
});
