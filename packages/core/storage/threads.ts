/**
 * The client read (ADR 0006): a thread and its attributes, read from the
 * record, for the board and the CLI. What a query selects, and in
 * what order, is the task selection's (`task-selection.ts`); each selected
 * thread is then read from `threads` and `attributes`, not from the old task
 * row the `tasks` view rebuilds.
 */

import type { Db } from "../db/port";
import { type Result, trySync } from "../result";
import { withDb } from "../runtime";
import {
	type AttributeRow,
	type Thread,
	type ThreadRow,
	TaskSchema,
	type TaskQuery,
	type TaskState,
} from "../schemas";
import { TABLES } from "./helpers";
import { placedRows } from "./task-rows";
import { selectTaskQuery, selectTaskSearch } from "./task-selection";

/** One SQL parameter naming every id in `ids`, so a read takes any number. */
const IDS_SEED = `SELECT value FROM json_each(?)`;

/**
 * Who wrote last, over the thread's two registers and every attribute ever
 * written (a removed one included), as the `task_rows` view decides it: the
 * latest clock, the thread's own register first on a tie.
 */
const latestWriter = (
	thread: ThreadRow,
	attributes: readonly AttributeRow[],
): string | null => {
	const writes = [
		{ at: thread.updated_at, by: thread.updated_by, rank: 0 },
		{ at: thread.state_updated_at, by: thread.state_updated_by, rank: 1 },
		...attributes
			.filter((a) => a.version > 0)
			.map((a) => ({ at: a.updated_at, by: a.updated_by, rank: 2 })),
	];
	writes.sort((a, b) =>
		a.at === b.at ? a.rank - b.rank : a.at < b.at ? 1 : -1,
	);
	return writes[0]?.by ?? null;
};

// These three accessors decode stored JSON. Validate it within the database read so a
// bad synced value returns a Result error before a CLI command or board view renders it.
const jsonAttributes = [
	["tags", TaskSchema.shape.tags],
	["scope_refs", TaskSchema.shape.scopeRefs],
	["verification", TaskSchema.shape.verification],
] as const;

const threadOf = (
	row: ThreadRow,
	attributes: readonly AttributeRow[],
): Thread => {
	const live: Record<string, string> = Object.create(null);
	for (const a of attributes)
		if (a.removed_at === null && a.value !== null) live[a.key] = a.value;
	for (const [key, schema] of jsonAttributes) {
		const value = live[key];
		if (!value) continue;
		const json = trySync((): unknown => JSON.parse(value));
		if (!json.ok || !schema.safeParse(json.value).success)
			throw new Error(`Invalid ${key} attribute on thread ${row.id}`);
	}
	const updatedAt = [
		row.updated_at,
		row.state_updated_at,
		...attributes.map((a) => a.updated_at),
	].reduce((max, at) => (at > max ? at : max));
	return {
		id: row.id,
		shortId: row.short_id || undefined,
		kind: row.kind,
		title: row.title,
		description: row.body || undefined,
		scopeUri: row.scope || undefined,
		parentTaskId: row.parent_id || undefined,
		state: (row.state as TaskState | null) ?? undefined,
		assignee: row.assignee || undefined,
		createdBy: row.created_by || undefined,
		createdAt: row.created_at,
		updatedAt,
		updatedBy: latestWriter(row, attributes) || undefined,
		version:
			row.version +
			row.state_version -
			1 +
			attributes.reduce((sum, a) => sum + a.version, 0),
		attributes: live,
	};
};

/** The visible threads `ids` names, in that order; an id that does not show is left out. */
const threadsByIds = (db: Db, ids: readonly string[]): Thread[] => {
	if (ids.length === 0) return [];
	const seed = JSON.stringify(ids);
	const rows = placedRows(db, TABLES.threads, "parent_id", IDS_SEED, [
		seed,
	]) as ThreadRow[];
	const attributes = new Map<string, AttributeRow[]>();
	for (const a of db
		.query<AttributeRow, [string]>(
			`SELECT * FROM ${TABLES.attributes} WHERE thread_id IN (${IDS_SEED})`,
		)
		.all(seed)) {
		const rows = attributes.get(a.thread_id);
		if (rows) rows.push(a);
		else attributes.set(a.thread_id, [a]);
	}
	const byId = new Map(
		rows.map((row) => [row.id, threadOf(row, attributes.get(row.id) ?? [])]),
	);
	return ids.flatMap((id) => byId.get(id) ?? []);
};

const idsOf = (rows: { id: string }[]): string[] => rows.map(({ id }) => id);

/** Selection, parent placement and attributes describe one revision, even during a sync pull. */
const readThreads = <T>(
	basePath: string,
	read: (db: Db) => T,
): Promise<Result<T>> =>
	withDb(basePath, (db) => db.transaction(() => read(db))());

export namespace Planner {
	/** The thread `id` names (its id, label or keyed id), or null when none shows. */
	export const getThread = async (
		basePath: string,
		id: string,
	): Promise<Result<Thread | null>> =>
		readThreads(basePath, (db) => {
			const found = db
				.query<{ id: string }, [string, string]>(
					`SELECT id FROM ${TABLES.threads} WHERE id = ? OR short_id = ?`,
				)
				.all(id, id);
			return threadsByIds(db, idsOf(found))[0] ?? null;
		});

	/** The threads `ids` names that show, in that order. */
	export const getThreads = async (
		basePath: string,
		ids: string[],
	): Promise<Result<Thread[]>> =>
		readThreads(basePath, (db) => threadsByIds(db, ids));

	/** The threads `query` selects, in its order: `queryTasks`, read from the record. */
	export const queryThreads = async (
		basePath: string,
		query: Partial<TaskQuery> = {},
	): Promise<Result<Thread[]>> =>
		readThreads(basePath, (db) => {
			const selection = selectTaskQuery(db, query);
			const rows = db
				.query<{ id: string }, typeof selection.params>(
					`SELECT id ${selection.sql} LIMIT ? OFFSET ?`,
				)
				.all(...selection.params, query.limit ?? 100, query.offset ?? 0);
			return threadsByIds(db, idsOf(rows));
		});

	/** The threads a full-text search finds, best first: `searchTasks`, read from the record. */
	export const searchThreads = async (
		basePath: string,
		searchQuery: string,
		opts: { state?: TaskState; scopeUri?: string; limit?: number } = {},
	): Promise<Result<Thread[]>> =>
		readThreads(basePath, (db) => {
			const selection = selectTaskSearch(searchQuery, opts);
			if (!selection) return [];
			const rows = db
				.query<{ id: string }, typeof selection.params>(
					`SELECT tasks.id ${selection.sql} LIMIT ?`,
				)
				.all(...selection.params, opts.limit ?? 20);
			return threadsByIds(db, idsOf(rows));
		});
}
