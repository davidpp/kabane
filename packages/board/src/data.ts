import {
	Checklist,
	type ChecklistChange,
	type ChecklistItemView,
	type ChecklistProgress,
	checklistModule,
} from "@kabane/checklist";
// The one module the whole board reads tracker data through. Everything talks to storage via the
// Planner.* functions over the configured Db provider (same path as the CLI — no server required),
// so a future swap to a remote client touches this file only.
import {
	CORE_THREAD_KINDS,
	type EntryKind,
	err,
	type ItemKind,
	ok,
	Planner,
	type Result,
	Runtime,
	TASK_STATE_DISPLAY,
	type Task,
	type TaskContextRef,
	type TaskEntry,
	type TaskLink,
	type TaskQuery,
	type TaskState,
	type TaskUpdate,
	type TaskWorkLog,
	type Thread,
	type UpstreamLink,
} from "@kabane/core";
import {
	type AnswerInput,
	Questions,
	type QuestionView,
	questionsModule,
} from "@kabane/questions";
import { Registry, registryModule } from "@kabane/registry";

export namespace BoardData {
	// Sections rendered top-to-bottom (linear-tui grouped-list order) — every one of the seven states,
	// so the board can reach anything it can write. Unresolved work leads, `someday` sits under it as
	// the parked backlog, and the closed archive trails. WHICH of these render is the `f` status
	// filter's business (see BoardNav.visibleSections), not this list's: it only fixes the order.
	// This is the DISPLAY order — the `[`/`]` state move uses the GTD progression below instead, so
	// a reordered display never changes what "next state" means.
	export const SECTION_STATES = [
		"in_progress",
		"next",
		"inbox",
		"waiting",
		"someday",
		"done",
		"cancelled",
	] as const satisfies readonly TaskState[];

	// Logical GTD progression for `[`/`]` (prev/next state), independent of the display order above.
	export const STATE_PROGRESSION = [
		"inbox",
		"next",
		"in_progress",
		"waiting",
		"done",
	] as const satisfies readonly TaskState[];

	export type SectionState = (typeof SECTION_STATES)[number];

	// The section of threads with no work state: a plain thread, or a kind with no workflow such as
	// a scope's `signal`. It is open, so it sits with the unresolved sections, after the parked
	// backlog and before the archive. A state key gives such a thread a state and moves it out.
	export const STATELESS = "stateless";
	export type SectionKey = SectionState | typeof STATELESS;

	/** Every section in display order: the states, and the stateless one among them. */
	export const SECTIONS = [
		"in_progress",
		"next",
		"inbox",
		"waiting",
		"someday",
		STATELESS,
		"done",
		"cancelled",
	] as const satisfies readonly SectionKey[];

	/** The section a task's row goes in: its state's, or the stateless one. */
	export const sectionOf = (task: Pick<Task, "state">): SectionKey =>
		task.state ?? STATELESS;

	/** A section's heading: its state's label, or `Threads` for the threads with none. */
	export const sectionLabel = (key: SectionKey): string =>
		key === STATELESS ? "Threads" : TASK_STATE_DISPLAY[key].label;

	// The two lifecycle buckets. `closed` is exactly what core's `includeClosed: false` excludes
	// (storage/tasks.ts: `state NOT IN ('done', 'cancelled')`), so the board's split and the query
	// layer's agree by construction rather than by coincidence. Everything else — someday included —
	// is unresolved: parked is not finished.
	const CLOSED_STATES: readonly TaskState[] = ["done", "cancelled"];

	export const isClosed = (state: SectionKey): boolean =>
		state !== STATELESS && CLOSED_STATES.includes(state);

	// The archive window for instant client-side tier-1 search, shared by done and cancelled. FTS
	// (tier 2) owns the deep archive; the loaded window is just the instant tier — 50 recent each is
	// enough for "did X land?" while FTS surfaces the full 800+ backlog within ~200ms.
	const ARCHIVE_LIMIT = 50;
	const OPEN_LIMIT = 100;

	// A visible top-level row plus its (depth-2, no deeper) subtasks. Planner nesting is one level, so
	// `children` never nest further.
	export type BoardRow = {
		task: Thread;
		children: Thread[];
		// The label its kind's declaration gives, when one is here; the row reads the stored name without.
		kindLabel?: string;
	};

	export type BoardSection = {
		state: SectionKey;
		label: string;
		rows: BoardRow[];
	};

	export type BoardFilters = {
		scopeUri?: string;
		kind?: ItemKind;
		// A task id to load past the section caps when it matches the filters: the one a host opened
		// the board on (BoardNav.openTask), so it keeps a row however old or deep it is.
		held?: string;
	};

	export type ScopeInfo = {
		scopeUri: string;
		label: string;
	};

	// How a host maps the board's cwd to a scope. Absent → the board shows all scopes.
	export type ScopeResolver = (cwd: string) => Promise<ScopeInfo | null>;

	// Pure list assembly (the tree seam — unit-tested without a DB). Groups top-level tasks into their
	// state sections and attaches children under their parent. Rules:
	//   - a subtask attached under its parent appears ONLY there (deduped from its own section);
	//   - a subtask that was NOT attached stays a top-level row in its own state section — its parent
	//     is past the cap, or closed and therefore never a subtask root. board.tsx marks such a row
	//     with its parent id so it doesn't read as a genuine root item;
	//   - empty sections are dropped.
	// `tasksByState` are the per-state query results (section candidates, the archive already capped);
	// `subtasks` are the children of the visible top-level tasks (fetched separately so done children
	// under an open parent still show).
	export const assembleSections = (
		tasksByState: Partial<Record<SectionKey, Thread[]>>,
		subtasks: Thread[],
	): BoardSection[] => {
		const visibleIds = new Set<string>();
		for (const state of SECTIONS) {
			for (const task of tasksByState[state] ?? []) visibleIds.add(task.id);
		}

		const childrenByParent = new Map<string, Thread[]>();
		// The ids that ACTUALLY ended up under a parent. This, not "the parent exists", is what earns
		// the dedupe below: a subtask only renders under its parent when it is in that parent's list.
		const attachedIds = new Set<string>();
		for (const sub of subtasks) {
			const parentId = sub.parentTaskId;
			if (!parentId || !visibleIds.has(parentId)) continue;
			const list = childrenByParent.get(parentId) ?? [];
			list.push(sub);
			childrenByParent.set(parentId, list);
			attachedIds.add(sub.id);
		}

		const sections: BoardSection[] = [];
		for (const state of SECTIONS) {
			const rows: BoardRow[] = [];
			for (const task of tasksByState[state] ?? []) {
				// Deduped: a child that is rendering under its parent doesn't render twice. Keyed on the
				// child actually being attached, NOT on its parent merely existing — a closed parent is
				// never a subtask root, so its children were never fetched and nothing would re-attach
				// them. Testing the parent here dropped them from both places (JCAB-30).
				if (attachedIds.has(task.id)) continue;
				rows.push({ task, children: childrenByParent.get(task.id) ?? [] });
			}
			if (rows.length > 0) {
				sections.push({ state, label: sectionLabel(state), rows });
			}
		}
		return sections;
	};

	// Load the grouped list: one query per state for the section rows, then one query per top-level
	// task for its subtasks. Two treatments, keyed off the lifecycle rather than off one state name:
	// unresolved states (someday included) load as a tree, ordered by creation; the closed archive
	// loads capped and recency-ordered. Planner nesting is one level, so tasks that already have a
	// parent can't be parents themselves and are skipped as query roots.
	export const loadBoard = async (
		basePath: string,
		filters: BoardFilters = {},
	): Promise<Result<BoardSection[]>> => {
		const tasksByState: Partial<Record<SectionKey, Thread[]>> = {};
		const parentIds: string[] = [];
		for (const state of SECTIONS) {
			const closed = isClosed(state);
			const query: Partial<TaskQuery> = {
				...(state === STATELESS ? { stateless: true } : { state }),
				kind: filters.kind,
				scopeUri: filters.scopeUri,
				includeClosed: closed,
				limit: closed ? ARCHIVE_LIMIT : OPEN_LIMIT,
				orderBy: closed ? "updatedAt" : "createdAt",
				orderDir: "desc",
			};
			const result = await Planner.queryThreads(basePath, query);
			if (!result.ok) return result;
			tasksByState[state] = result.value;
			// Archive rows render FLAT (search results, not a tree): skipping them as subtask roots
			// keeps the two archive windows from adding a per-parent query each to every 5s poll.
			// Someday is NOT archive — a parked parent still has children worth seeing.
			if (closed) continue;
			for (const task of result.value) {
				if (!task.parentTaskId) parentIds.push(task.id);
			}
		}

		// The held task joins its state's section like a query result: an open top-level one is a
		// subtask root, and a subtask is a row of its own unless its parent's subtasks take it in.
		const held = await heldTask(basePath, filters, tasksByState);
		if (!held.ok) return held;
		const extra = held.value;
		if (extra) {
			const section = sectionOf(extra);
			tasksByState[section] = [...(tasksByState[section] ?? []), extra];
			if (!extra.parentTaskId && !isClosed(section)) parentIds.push(extra.id);
		}

		const subtasks = await loadSubtasks(basePath, parentIds, filters.kind);
		if (!subtasks.ok) return subtasks;
		// Past its parent's subtask cap, the held subtask still goes under it.
		if (
			extra?.parentTaskId &&
			parentIds.includes(extra.parentTaskId) &&
			!subtasks.value.some((t) => t.id === extra.id)
		)
			subtasks.value.push(extra);

		return ok(
			await withKindLabels(
				basePath,
				assembleSections(tasksByState, subtasks.value),
			),
		);
	};

	// The subtasks of the given roots, oldest first, closed ones included.
	const loadSubtasks = async (
		basePath: string,
		parentIds: readonly string[],
		kind: ItemKind | undefined,
	): Promise<Result<Thread[]>> => {
		const subtasks: Thread[] = [];
		for (const parentId of parentIds) {
			const result = await Planner.queryThreads(basePath, {
				parentTaskId: parentId,
				kind,
				includeClosed: true,
				limit: OPEN_LIMIT,
				orderBy: "createdAt",
				orderDir: "asc",
			});
			if (!result.ok) return result;
			subtasks.push(...result.value);
		}
		return ok(subtasks);
	};

	// `filters.held`, read when the section queries left it out and it matches the filters the way
	// they match (exact scope, kind); undefined otherwise, or when it is gone.
	const heldTask = async (
		basePath: string,
		{ held, scopeUri, kind }: BoardFilters,
		tasksByState: Partial<Record<SectionKey, Thread[]>>,
	): Promise<Result<Thread | undefined>> => {
		if (held === undefined) return ok(undefined);
		const loaded = Object.values(tasksByState).some((tasks) =>
			tasks.some((task) => task.id === held),
		);
		if (loaded) return ok(undefined);
		const found = await Planner.getThread(basePath, held);
		if (!found.ok) return found;
		const task = found.value;
		const matches =
			task !== null &&
			(kind === undefined || task.kind === kind) &&
			(scopeUri === undefined || task.scopeUri === scopeUri);
		return ok(matches ? task : undefined);
	};

	// Every open job on the device, whatever its scope or its board filters, oldest first: the Jobs
	// tab's rows. A paused one (someday) included; a closed one is no longer a job.
	export const loadJobs = async (basePath: string): Promise<Result<Thread[]>> =>
		Planner.queryThreads(basePath, {
			kind: "job",
			includeDeferred: true,
			limit: OPEN_LIMIT,
			orderBy: "createdAt",
			orderDir: "asc",
		});

	// FTS5 search for tier-2 results (description/tag matches, done beyond the loaded window, open
	// tasks beyond the per-state caps). Returns flat tasks — the board merge fn handles section placement.
	export const searchBoard = async (
		basePath: string,
		query: string,
		filters: BoardFilters = {},
	): Promise<Result<Thread[]>> => {
		return Planner.searchThreads(basePath, query, {
			scopeUri: filters.scopeUri,
			limit: 50,
		});
	};

	// Full assembled brief for a task: what `y` copies and the copilot reads. The agent's view of a
	// task; the detail view reads the records instead (taskDetail).
	export const taskBrief = async (
		basePath: string,
		id: string,
	): Promise<Result<string>> => {
		return Planner.assembleContext(basePath, id);
	};

	/**
	 * Everything the detail view shows about a task: the same reads the agent brief makes, handed
	 * over as records so the view can place each one once.
	 */
	export type DetailRecords = {
		task: Thread;
		// Its timeline, every kind, oldest first: comments, handoffs, and kinds no module declares.
		entries: TaskEntry[];
		// The entry kinds the host's modules declare, in registration order: which of them the
		// description lifts, and under what title and framing line.
		kinds: EntryKind[];
		workLogs: TaskWorkLog[];
		links: TaskLink[];
		// The parent and every linked task, for naming them in the meta lines.
		neighbors: Thread[];
		upstream: UpstreamLink[];
		// The task's children, oldest first, closed and deferred ones included.
		subtasks: Thread[];
		// The curated input context (PRD, ADR, research…), as identities: label, kind and ref.
		contextRefs: TaskContextRef[];
		// The decisions agents filed on it (`kabane_ask`), every status, oldest first.
		questions: QuestionView[];
		// Its checklist's live items, in list order.
		checklist: ChecklistItemView[];
		// Its kind's label where core, a module or its exact scope declares the kind; else its name.
		kindLabel: string;
		// The declared attributes set on it, by key: the value as stored, and the label its scope's
		// declaration gives that value. A key or value the device has no declaration for has none.
		attributes: AttributeValue[];
	};

	export type AttributeValue = { key: string; value: string; label?: string };

	// A module's table exists only where the host registered the module (the CLI registers both). A
	// host that did not has no decisions or checklist to show, which is not a failed read.
	const registered = (name: string): boolean =>
		Runtime.modules().some((module) => module.name === name);
	const asksQuestions = (): boolean => registered(questionsModule.name);
	const keepsChecklists = (): boolean => registered(checklistModule.name);
	const keepsRegistry = (): boolean => registered(registryModule.name);

	/**
	 * The label of each kind a thread in `scopeUri` can have, by name: from that exact scope's
	 * published kinds when the registry is here, otherwise from core and the registered modules. A
	 * kind missing from it reads by its stored name, as when the extension that declared it is
	 * disabled (ADR 0010); a failed registry read gives code's labels, since a label never fails a
	 * read.
	 */
	const kindLabelsIn = async (
		basePath: string,
		scopeUri: string | undefined,
	): Promise<ReadonlyMap<string, string>> => {
		const code = [
			...CORE_THREAD_KINDS,
			...Runtime.threadKinds().map(({ kind }) => kind),
		];
		const declared =
			keepsRegistry() && scopeUri
				? await Registry.kinds(basePath, scopeUri)
				: ok({ kinds: code });
		const kinds = declared.ok ? declared.value.kinds : code;
		return new Map(kinds.map((kind) => [kind.name, kind.label]));
	};

	const kindLabelOf = async (
		basePath: string,
		task: Thread,
	): Promise<Result<string>> =>
		ok(
			(await kindLabelsIn(basePath, task.scopeUri)).get(task.kind) ?? task.kind,
		);

	/** Each top-level row with its kind's label, read once per scope the rows are in. */
	const withKindLabels = async (
		basePath: string,
		sections: BoardSection[],
	): Promise<BoardSection[]> => {
		const labels = new Map<string, ReadonlyMap<string, string>>();
		for (const section of sections)
			for (const { task } of section.rows) {
				const scope = task.scopeUri ?? "";
				if (!labels.has(scope))
					labels.set(scope, await kindLabelsIn(basePath, task.scopeUri));
			}
		return sections.map((section) => ({
			...section,
			rows: section.rows.map((row) => {
				const label = labels.get(row.task.scopeUri ?? "")?.get(row.task.kind);
				return label === undefined ? row : { ...row, kindLabel: label };
			}),
		}));
	};

	/** The declared attributes on `task`, each value with its choice's label in the task's scope. */
	const attributesOf = async (
		basePath: string,
		task: Thread,
	): Promise<Result<AttributeValue[]>> => {
		const stored = await Planner.getCustomAttributes(basePath, task.id);
		if (!stored.ok) return stored;
		const entries = Object.entries(stored.value);
		if (entries.length === 0) return ok([]);
		const declared =
			keepsRegistry() && task.scopeUri
				? await Registry.list(basePath, task.scopeUri)
				: ok([]);
		const declarations = declared.ok ? declared.value : [];
		return ok(
			entries.map(([key, value]): AttributeValue => {
				const label = declarations
					.find((declaration) => declaration.key === key)
					?.choices.find((choice) => choice.value === value)?.label;
				return label ? { key, value, label } : { key, value };
			}),
		);
	};

	const taskQuestions = async (
		basePath: string,
		id: string,
	): Promise<Result<QuestionView[]>> =>
		asksQuestions() ? Questions.list(basePath, { id, status: "all" }) : ok([]);

	/**
	 * Open decisions by task id, across the whole tracker: the rows' badges and `u`'s filter. A
	 * board's rows are a window on it, so a count for a task not loaded is never read.
	 */
	export const openQuestionCounts = async (
		basePath: string,
	): Promise<Result<Map<string, number>>> => {
		if (!asksQuestions()) return ok(new Map());
		const open = await Questions.list(basePath, { status: "open" });
		if (!open.ok) return open;
		const counts = new Map<string, number>();
		for (const row of open.value)
			counts.set(row.taskId, (counts.get(row.taskId) ?? 0) + 1);
		return ok(counts);
	};

	/**
	 * A decision answered on its issue's detail, as `kabane_answer` answers it: the last one closed
	 * moves a waiting issue to `next`, and `moved` says so.
	 */
	export const answerDecision = async (
		basePath: string,
		input: AnswerInput,
	): Promise<Result<{ question: QuestionView; moved: boolean }>> =>
		Questions.answer(basePath, input);

	const taskChecklist = async (
		basePath: string,
		id: string,
	): Promise<Result<ChecklistItemView[]>> =>
		keepsChecklists() ? Checklist.list(basePath, id) : ok([]);

	/**
	 * Done and total items by task id, across the whole tracker, for the cards' `3/5`. One query: a
	 * checklist write leaves the task row alone, so the poll reads this beside the rows every time.
	 */
	export const checklistProgress = async (
		basePath: string,
	): Promise<Result<Map<string, ChecklistProgress>>> =>
		keepsChecklists() ? Checklist.progress(basePath) : ok(new Map());

	/** One item ticked or unticked from its issue's detail, as `kabane_checklistTick` does it. */
	export const tickItem = async (
		basePath: string,
		itemId: string,
		done: boolean,
	): Promise<Result<ChecklistChange>> =>
		Checklist.tick(basePath, { items: [`id:${itemId}`], done });

	// A parent with more subtasks than this is a plan, and the view names the first ones only.
	const SUBTASK_LIMIT = 200;

	const neighborIds = (task: Thread, links: TaskLink[]): string[] => {
		const ids = new Set<string>();
		if (task.parentTaskId) ids.add(task.parentTaskId);
		for (const link of links)
			ids.add(link.sourceId === task.id ? link.targetId : link.sourceId);
		ids.delete(task.id);
		return [...ids];
	};

	// The detail view's records for one task. A read that fails fails the whole load: a view that
	// silently dropped the comments would read as "no comments", which is not true.
	export const taskDetail = async (
		basePath: string,
		id: string,
	): Promise<Result<DetailRecords>> => {
		const task = await Planner.getThread(basePath, id);
		if (!task.ok) return task;
		if (!task.value) return err(new Error(`task ${id} not found`));
		const [
			entries,
			workLogs,
			links,
			upstream,
			subtasks,
			contextRefs,
			questions,
			checklist,
			kindLabel,
			attributes,
		] = await Promise.all([
			Planner.getEntries(basePath, id),
			Planner.getWorkLogs(basePath, id),
			Planner.getLinksForTask(basePath, id),
			Planner.getUpstreamLinksForTask(basePath, id),
			Planner.queryThreads(basePath, {
				parentTaskId: task.value.id,
				includeClosed: true,
				includeDeferred: true,
				orderBy: "createdAt",
				orderDir: "asc",
				limit: SUBTASK_LIMIT,
			}),
			Planner.getContextRefs(basePath, task.value.id),
			taskQuestions(basePath, task.value.id),
			taskChecklist(basePath, task.value.id),
			kindLabelOf(basePath, task.value),
			attributesOf(basePath, task.value),
		]);
		if (!entries.ok) return entries;
		if (!workLogs.ok) return workLogs;
		if (!links.ok) return links;
		if (!upstream.ok) return upstream;
		if (!subtasks.ok) return subtasks;
		if (!contextRefs.ok) return contextRefs;
		if (!questions.ok) return questions;
		if (!checklist.ok) return checklist;
		if (!kindLabel.ok) return kindLabel;
		if (!attributes.ok) return attributes;
		const neighbors = await Planner.getThreads(
			basePath,
			neighborIds(task.value, links.value),
		);
		if (!neighbors.ok) return neighbors;
		return ok({
			task: task.value,
			entries: entries.value,
			kinds: Runtime.modules().flatMap((module) => module.kinds ?? []),
			workLogs: workLogs.value,
			links: links.value,
			neighbors: neighbors.value,
			upstream: upstream.value,
			subtasks: subtasks.value,
			contextRefs: contextRefs.value,
			questions: questions.value,
			checklist: checklist.value,
			kindLabel: kindLabel.value,
			attributes: attributes.value,
		});
	};

	/** The record kinds an open detail view shows that can change while the task row does not. */
	export type StampParts = {
		entries: readonly TaskEntry[];
		workLogs: readonly TaskWorkLog[];
		links: readonly TaskLink[];
		upstream: readonly UpstreamLink[];
		questions: readonly QuestionView[];
		checklist: readonly ChecklistItemView[];
	};

	const latest = (stamps: readonly string[]): string =>
		stamps.reduce((newest, at) => (at > newest ? at : newest), "");

	/**
	 * A fingerprint of those records: a count and the newest timestamp per kind. The checklist is fingerprinted
	 * item by item (id, version, `updatedAt`): a write synced from another device can land on an
	 * older item with an older timestamp, which leaves the count and the newest one as they were.
	 * Two stamps differ when a record landed, went away or changed; pure, so a stamp read fresh and
	 * one taken from loaded records agree.
	 */
	export const stampOf = (parts: StampParts): string =>
		[
			`e${parts.entries.length}@${latest(parts.entries.map((e) => e.updatedAt ?? e.createdAt))}`,
			`w${parts.workLogs.length}@${latest(parts.workLogs.map((w) => w.createdAt))}`,
			`l${parts.links
				.map((l) => `${l.id}:${l.type}`)
				.sort()
				.join(",")}`,
			`u${parts.upstream.length}@${latest(parts.upstream.map((u) => u.updatedAt))}`,
			`q${parts.questions.length}@${latest(parts.questions.map((q) => q.updatedAt))}`,
			`k${parts.checklist.map((k) => `${k.id}:${k.version}:${k.updatedAt}`).join(",")}`,
		].join("|");

	/** The stamp of records already loaded, to compare the next `detailStamp` against. */
	export const recordsStamp = (records: DetailRecords): string =>
		stampOf({
			entries: records.entries,
			workLogs: records.workLogs,
			links: records.links,
			upstream: records.upstream,
			questions: records.questions,
			checklist: records.checklist,
		});

	/**
	 * The stamp of a task's records as they stand now, for the poll to decide whether the open detail
	 * view needs `taskDetail` again. One read per kind and none per neighbor, which is
	 * what makes it cheaper than the load it guards.
	 */
	export const detailStamp = async (
		basePath: string,
		id: string,
	): Promise<Result<string>> => {
		const [entries, workLogs, links, upstream, questions, checklist] =
			await Promise.all([
				Planner.getEntries(basePath, id),
				Planner.getWorkLogs(basePath, id),
				Planner.getLinksForTask(basePath, id),
				Planner.getUpstreamLinksForTask(basePath, id),
				taskQuestions(basePath, id),
				taskChecklist(basePath, id),
			]);
		if (!entries.ok) return entries;
		if (!workLogs.ok) return workLogs;
		if (!links.ok) return links;
		if (!upstream.ok) return upstream;
		if (!questions.ok) return questions;
		if (!checklist.ok) return checklist;
		return ok(
			stampOf({
				entries: entries.value,
				workLogs: workLogs.value,
				links: links.value,
				upstream: upstream.value,
				questions: questions.value,
				checklist: checklist.value,
			}),
		);
	};

	// Every task id in the loaded sections, parents and children alike.
	const taskIdsOf = (sections: BoardSection[]): string[] => {
		const ids: string[] = [];
		for (const section of sections) {
			for (const row of section.rows) {
				ids.push(row.task.id);
				for (const child of row.children) ids.push(child.id);
			}
		}
		return ids;
	};

	// Which of the loaded tasks point at an external issue. A set of ids, not the links themselves:
	// the row asks one yes/no question, and one query answers it for every row at once. WHICH issue a
	// row points at is read on demand, when something actually opens it.
	export const loadLinkedTaskIds = async (
		basePath: string,
		sections: BoardSection[],
	): Promise<Result<Set<string>>> => {
		const summaries = await Planner.getUpstreamSummariesForTasks(
			basePath,
			taskIdsOf(sections),
		);
		if (!summaries.ok) return summaries;
		return ok(new Set(summaries.value.map((summary) => summary.taskId)));
	};

	// The external issues one task points at, in creation order. Read on the keypress that opens one,
	// so the board's poll never pays for it.
	export const taskLinks = async (
		basePath: string,
		id: string,
	): Promise<Result<UpstreamLink[]>> => {
		return Planner.getUpstreamLinksForTask(basePath, id);
	};

	// State mutations (used by the keyboard actions).
	export const setTaskState = async (
		basePath: string,
		id: string,
		state: TaskState,
	): Promise<Result<Task | null>> => {
		return Planner.updateTask(basePath, id, { state });
	};

	export const markDone = async (
		basePath: string,
		id: string,
	): Promise<Result<Task | null>> => {
		return Planner.updateTask(basePath, id, { state: "done" });
	};

	// The review op: clears the needsReview flag and stamps the verification record — NOT a bare
	// boolean flip. Review is a flag lifecycle, never a state (packages/core/AGENTS.md: `needs_review`
	// is not one of the 7 canonical states).
	export const markReviewed = async (
		basePath: string,
		id: string,
		reviewer = "human",
	): Promise<Result<Task | null>> => {
		return Planner.updateTask(basePath, id, {
			needsReview: false,
			verification: {
				status: "passed",
				method: "manual",
				verifiedAt: new Date().toISOString(),
				verifiedBy: reviewer,
			},
		});
	};

	// Apply a ctrl-z reverse patch — every board mutation is one updateTask, so its inverse is too. The
	// patch is typed locally (not from nav) to keep data.ts the lower layer with no cycle back to the reducer.
	export const applyUndo = async (
		basePath: string,
		id: string,
		patch: Partial<Pick<TaskUpdate, "needsReview" | "verification">> & {
			state?: TaskState | null;
		},
	): Promise<Result<Task | null>> => {
		return Planner.updateTask(basePath, id, patch);
	};
}
