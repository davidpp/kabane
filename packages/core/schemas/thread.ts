/**
 * A thread as a client reads it (ADR 0006): the thread row's own fields, and
 * every attribute on it as stored. What used to be a task column and is an
 * attribute now (priority, deadline, tags, ...) is read with `ThreadAttr`,
 * which gives it the type and the default the old `Task` row had. An
 * attribute core declares nothing about is in `attributes` all the same, so a
 * client can show it without a new field here.
 */

import type {
	ItemKind,
	Provenance,
	TaskPriority,
	TaskState,
	Verification,
} from "./task";

/** Every live attribute on a thread: its key, and its value as stored (text). */
export type ThreadAttributes = Readonly<Record<string, string>>;

export type Thread = {
	id: string;
	shortId?: string;
	kind: ItemKind;
	title: string;
	description?: string;
	scopeUri?: string;
	/** As the record places it: absent at the root, and where a parent cycle breaks. */
	parentTaskId?: string;
	state?: TaskState;
	assignee?: string;
	createdBy?: string;
	createdAt: string;
	/** The latest write to the thread or any of its attributes. */
	updatedAt: string;
	/** Who made that write. */
	updatedBy?: string;
	/** Every write to the thread and its attributes, the first one 1. */
	version: number;
	attributes: ThreadAttributes;
};

const json = <T>(value: string | undefined): T | undefined =>
	value ? (JSON.parse(value) as T) : undefined;

const text = (value: string | undefined): string | undefined =>
	value || undefined;

/**
 * The attributes core declares, each under the key migration 14 stored it at
 * (`TASK_ATTRIBUTES`, `record-migration.ts`), typed and defaulted as the
 * `task_rows` view reads them.
 */
export namespace ThreadAttr {
	export const priority = (thread: Thread): TaskPriority =>
		(thread.attributes.priority as TaskPriority | undefined) ?? "normal";

	export const deadline = (thread: Thread): string | undefined =>
		text(thread.attributes.deadline);

	export const deferUntil = (thread: Thread): string | undefined =>
		text(thread.attributes.defer_until);

	export const completedAt = (thread: Thread): string | undefined =>
		text(thread.attributes.completed_at);

	export const tags = (thread: Thread): string[] =>
		json<string[]>(thread.attributes.tags) ?? [];

	export const projectId = (thread: Thread): string | undefined =>
		text(thread.attributes.project_id);

	export const context = (thread: Thread): string | undefined =>
		text(thread.attributes.context);

	export const needsReview = (thread: Thread): boolean =>
		Boolean(Number.parseInt(thread.attributes.needs_review ?? "0", 10));

	export const reviewedAt = (thread: Thread): string | undefined =>
		text(thread.attributes.reviewed_at);

	export const reviewedBy = (thread: Thread): string | undefined =>
		text(thread.attributes.reviewed_by);

	export const verification = (thread: Thread): Verification | undefined =>
		json<Verification>(thread.attributes.verification);

	export const confidence = (thread: Thread): number | undefined => {
		const value = thread.attributes.confidence;
		return value === undefined ? undefined : Number.parseFloat(value);
	};

	export const scopeRefs = (
		thread: Thread,
	): { scopeUri: string; role: "related" | "blocked_by" }[] | undefined =>
		json(thread.attributes.scope_refs);

	/** Where the thread came from; who found it is the thread's creator. */
	export const provenance = (thread: Thread): Provenance => ({
		source:
			(thread.attributes.source as Provenance["source"] | undefined) ?? "human",
		sourceId: text(thread.attributes.source_id),
		sourceUrl: text(thread.attributes.source_url),
		discoveredAt: thread.attributes.discovered_at ?? thread.createdAt,
		discoveredBy: thread.createdBy,
	});
}
