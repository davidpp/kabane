// What the board reads from the tracker and the host: the first load scoped to the detected project
// (`esc` widens to all scopes) and open on the issue the host named, the issues the host asks it to
// open later, a 5s poll that keeps it fresh, the reload a write asks for, and the FTS search merged
// into the rows. Selection survives every reload by task id (BoardNav.withSections).
import type { Thread } from "@kabane/core";
import type { ActivitySource, JobSource } from "@kabane/extension";
import type { RefObject } from "react";
import { useCallback, useEffect, useRef, useState } from "react";
import { BoardActivity } from "./activity";
import type { BoardStore } from "./board-store";
import { BoardChecklist } from "./checklist";
import { BoardData } from "./data";
import { BoardDecisions } from "./decisions";
import type { BoardJobs } from "./jobs";
import { BoardNav } from "./nav";
import { type SetNotice, useOwnNotice } from "./notice";
import type { Copilot, OpenRequests } from "./ports";
import { BoardTabs } from "./tabs";

const POLL_INTERVAL_MS = 5000;
// Stable identity so a board with nothing linked doesn't re-render on it.
const EMPTY_LINKS: ReadonlySet<string> = new Set<string>();

export type BoardFeed = {
	// The project the board opened on, null when it opened on all scopes; its ref for the callbacks.
	scope: BoardData.ScopeInfo | null;
	scopeRef: RefObject<BoardData.ScopeInfo | null>;
	// In-flight host cards and awaiting-input questions, refreshed by the same poll as the board data. A
	// failed activity read keeps the previous map — the board is a glance surface, badges degrade quietly.
	activity: BoardActivity.ActivityMap;
	// Thread ids pointing at an external issue, refreshed by the same poll. Degrades the same way the
	// activity map does: a failed read keeps the last-good set rather than un-glyphing every row.
	linked: ReadonlySet<string>;
	// Why the first load failed; `retry` loads again.
	error: string | null;
	retry: () => void;
	// Reload with the filters `s` implies, merging the rows in.
	reload: (s: BoardNav.BoardState) => Promise<void>;
};

// The Jobs tab's rows: every open job, with what the host's source says of each. A failed read of
// the jobs is undefined, so the last-good rows stay; a failed or absent source leaves each job its
// item alone, as a board without the extension shows it.
const loadJobs = async (
	basePath: string,
	source: JobSource | undefined,
): Promise<BoardJobs.Job[] | undefined> => {
	const tasks = await BoardData.loadJobs(basePath);
	if (!tasks.ok) return undefined;
	const facts = source
		? await source.facts(tasks.value.map((task) => task.id))
		: undefined;
	return tasks.value.map((task) => {
		const described = facts?.ok ? facts.value[task.id] : undefined;
		return described ? { task, facts: described } : { task };
	});
};

// One read of what a load puts on the board: its rows, the host's activity, the jobs, and the badges
// read across the whole tracker (open decisions, checklist progress). A badge read that failed is
// undefined, so the last-good badges stay, as a failed activity read keeps the last-good map.
const loadFeed = async (
	basePath: string,
	filters: BoardData.BoardFilters,
	{
		activitySource,
		jobSource,
	}: { activitySource: ActivitySource; jobSource: JobSource | undefined },
) => {
	const [rows, activity, counts, progress, jobs] = await Promise.all([
		BoardData.loadBoard(basePath, filters),
		BoardActivity.loadActivity(activitySource),
		BoardData.openQuestionCounts(basePath),
		BoardData.checklistProgress(basePath),
		loadJobs(basePath, jobSource),
	]);
	return {
		rows,
		activity,
		counts: counts.ok ? counts.value : undefined,
		progress: progress.ok ? progress.value : undefined,
		jobs,
		jobSource: jobSource !== undefined,
	};
};

// A host with a job source keeps the Jobs tab in the bar, a job or none.
const withJobs = (
	state: BoardNav.BoardState,
	{ jobs, jobSource }: Awaited<ReturnType<typeof loadFeed>>,
): BoardNav.BoardState => {
	const sourced = jobSource ? BoardTabs.withJobSource(state) : state;
	return jobs ? BoardTabs.withJobs(sourced, jobs) : sourced;
};

// A reload's rows, badges and jobs, merged into the state on screen.
const withFeed = (
	prev: BoardNav.BoardState,
	sections: BoardData.BoardSection[],
	feed: Awaited<ReturnType<typeof loadFeed>>,
): BoardNav.BoardState =>
	withJobs(
		BoardChecklist.withProgress(
			BoardNav.withSections(prev, sections, feed.counts),
			feed.progress,
		),
		feed,
	);

// The first state over the first load's rows: the copilot's port in, the badges counted, the Jobs tab
// in the bar when the host has a job source, and open on the host's issue when it named one.
const firstState = (
	sections: BoardData.BoardSection[],
	feed: Awaited<ReturnType<typeof loadFeed>>,
	scoped: boolean,
	copilot: Copilot | undefined,
	open: { taskId: string } | undefined,
): BoardNav.BoardState => {
	const first = withJobs(
		BoardChecklist.withProgress(
			BoardDecisions.withCounts(
				BoardNav.withCopilotPort(BoardNav.init(sections, { scoped }), {
					shortcuts: copilot?.shortcuts() ?? [],
					actor: copilot?.actor ?? null,
				}),
				feed.counts,
			),
			feed.progress,
		),
		feed,
	);
	return open ? BoardNav.openTask(first, open.taskId) : first;
};

// Why the first load failed, and a retry counter so the initial-load effect can be re-triggered by
// `r` from the error screen.
const useRetry = () => {
	const [error, setError] = useState<string | null>(null);
	const [retryCount, setRetryCount] = useState(0);
	const retry = useCallback((): void => {
		setError(null);
		setRetryCount((c) => c + 1);
	}, []);
	return { error, setError, retryCount, retry };
};

export const useBoardFeed = ({
	cwd,
	basePath,
	activitySource,
	jobSource,
	resolveScope,
	copilot,
	open,
	store: { state, ref, set, update },
	setNotice,
	refreshDetail,
}: {
	cwd: string;
	basePath: string;
	activitySource: ActivitySource;
	jobSource: JobSource | undefined;
	resolveScope: BoardData.ScopeResolver | undefined;
	// Its shortcuts and actor go into the first state.
	copilot: Copilot | undefined;
	// The issue the first state opens on (BoardNav.openTask); absent, it opens on the board.
	open: { taskId: string } | undefined;
	store: BoardStore;
	setNotice: SetNotice;
	// Every reload checks the open detail view's records too.
	refreshDetail: (taskId: string) => Promise<void>;
}): BoardFeed => {
	const [scope, setScope] = useState<BoardData.ScopeInfo | null>(null);
	const scopeRef = useRef<BoardData.ScopeInfo | null>(null);
	scopeRef.current = scope;
	const [activity, setActivity] = useState<BoardActivity.ActivityMap>(
		BoardActivity.emptyActivity(),
	);
	const [linked, setLinked] = useState<ReadonlySet<string>>(EMPTY_LINKS);
	const { error, setError, retryCount, retry } = useRetry();

	const filtersFor = useCallback(
		(s: BoardNav.BoardState): BoardData.BoardFilters => ({
			kind: s.kind === "all" ? undefined : s.kind,
			scopeUri: s.scoped ? scopeRef.current?.scopeUri : undefined,
			held: s.held ?? undefined,
		}),
		[],
	);

	const fireFts = useSearch(basePath, filtersFor, { state, ref, update });
	const loadError = useOwnNotice(setNotice);

	// Reload columns using the filters implied by `s`, then merge them in preserving selection.
	// When a query is active, re-fire the FTS search after the reload so tier-2 results stay merged.
	const reload = useCallback(
		async (s: BoardNav.BoardState): Promise<void> => {
			const sources = { activitySource, jobSource };
			const feed = await loadFeed(basePath, filtersFor(s), sources);
			const result = feed.rows;
			if (!result.ok) {
				// Non-fatal: keep last-good state, surface as a transient notice.
				loadError.raise({ text: result.error.message, tone: "error" });
				return;
			}
			// A good load takes back its own failure's notice, never an act's error the reload follows.
			loadError.clear();
			update((prev) => withFeed(prev, result.value, feed));
			if (feed.activity.ok) setActivity(feed.activity.value);
			const links = await BoardData.loadLinkedTaskIds(basePath, result.value);
			if (links.ok) setLinked(links.value);
			if (BoardNav.activeQuery(s.search)) void fireFts(s);
			if (s.view.type === "detail") void refreshDetail(s.view.taskId);
		},
		[
			basePath,
			filtersFor,
			fireFts,
			activitySource,
			jobSource,
			refreshDetail,
			update,
			loadError,
		],
	);

	// Initial load: detect scope, then build the first state scoped to the project (if any).
	// retryCount is in deps so `r` from the error screen re-triggers this effect.
	useEffect(() => {
		void retryCount;
		let cancelled = false;
		void (async () => {
			const detected = resolveScope ? await resolveScope(cwd) : null;
			const filters: BoardData.BoardFilters = {
				...(detected ? { scopeUri: detected.scopeUri } : {}),
				...(open ? { held: open.taskId } : {}),
			};
			const feed = await loadFeed(basePath, filters, {
				activitySource,
				jobSource,
			});
			const result = feed.rows;
			if (cancelled) return;
			setScope(detected);
			if (feed.activity.ok) setActivity(feed.activity.value);
			if (!result.ok) {
				setError(result.error.message);
				return;
			}
			const links = await BoardData.loadLinkedTaskIds(basePath, result.value);
			if (cancelled) return;
			if (links.ok) setLinked(links.value);
			set(firstState(result.value, feed, Boolean(detected), copilot, open));
		})();
		return () => {
			cancelled = true;
		};
	}, [
		cwd,
		basePath,
		resolveScope,
		activitySource,
		jobSource,
		copilot,
		open,
		retryCount,
		set,
		setError,
	]);

	// 5s background poll — reloads with whatever filters are currently active.
	useEffect(() => {
		const timer = setInterval(() => {
			const current = ref.current;
			if (current) void reload(current);
		}, POLL_INTERVAL_MS);
		return () => clearInterval(timer);
	}, [reload, ref]);

	return { scope, scopeRef, activity, linked, error, retry, reload };
};

// A host's requests to open a task, taken once the first load is in so one never lands on a board
// with no rows yet. Each opens at once, over the filters widened to hold it. When the rows on screen
// were loaded under other filters, or do not hold it, a reload brings it in and the open lands again
// so the board under the detail shows its row, unless the human has moved on since.
export const useOpenRequests = (
	requests: OpenRequests | undefined,
	{ state, ref, set, update }: BoardStore,
	scopeRef: RefObject<BoardData.ScopeInfo | null>,
	reload: (s: BoardNav.BoardState) => Promise<void>,
): void => {
	const openRequested = useCallback(
		(task: Thread): void => {
			const current = ref.current;
			if (!current) return;
			const widened = BoardNav.widenFor(
				current,
				task,
				scopeRef.current?.scopeUri,
			);
			const opened = BoardNav.openTask(widened, task.id);
			set(opened);
			if (widened === current && BoardNav.taskById(current, task.id)) return;
			void reload(opened).then(() =>
				update((prev) =>
					prev.view.type === "detail" && prev.view.taskId === task.id
						? BoardNav.openTask(prev, task.id)
						: prev,
				),
			);
		},
		[ref, scopeRef, set, update, reload],
	);
	const loaded = state !== null;
	useEffect(
		() => (loaded ? requests?.subscribe(openRequested) : undefined),
		[loaded, requests, openRequested],
	);
};

// Tier-2 FTS: debounced 200ms while typing, immediate on commit. Fires on every search query change
// so FTS results merge into the board alongside the instant client-side tier-1 filter. Hands back
// the search itself, which every reload fires again so its results stay merged.
const useSearch = (
	basePath: string,
	filtersFor: (s: BoardNav.BoardState) => BoardData.BoardFilters,
	{ state, ref, update }: Pick<BoardStore, "state" | "ref" | "update">,
): ((s: BoardNav.BoardState) => Promise<void>) => {
	// Fire the FTS tier-2 search and merge results into the current state.
	const fireFts = useCallback(
		async (s: BoardNav.BoardState): Promise<void> => {
			const query = BoardNav.activeQuery(s.search);
			if (!query) return;
			const result = await BoardData.searchBoard(
				basePath,
				query,
				filtersFor(s),
			);
			if (!result.ok) return;
			update((prev) => BoardNav.withSearchResults(prev, query, result.value));
		},
		[basePath, filtersFor, update],
	);

	const searchQuery = state?.search.mode !== "off" ? state?.search.query : null;
	const searchMode = state?.search.mode ?? "off";
	useEffect(() => {
		const current = ref.current;
		if (!current || searchMode === "off" || !searchQuery) return;
		// Committed queries fire immediately (user pressed enter).
		const delay = searchMode === "committed" ? 0 : 200;
		const timer = setTimeout(() => {
			const latest = ref.current;
			if (latest) void fireFts(latest);
		}, delay);
		return () => clearTimeout(timer);
	}, [searchQuery, searchMode, fireFts, ref]);
	return fireFts;
};
