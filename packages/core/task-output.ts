import { z } from "zod";
import { err, ok, type Result } from "./result";
import { type Task, type Thread, ThreadAttr } from "./schemas";

export const ResponseFormatSchema = z.enum(["concise", "full"]);
export const QUEUE_BYTES = 16 * 1024;
export const RECEIPT_BYTES = 2 * 1024;
export const serializedBytes = (value: unknown): number =>
	new TextEncoder().encode(JSON.stringify(value)).length;
const FULL_READ = "kabane_get with id; CLI: kabane show <id> --json";
const IDENTITY_ERROR =
	"Concise identity cannot fit the byte budget; no mutation occurred. Use responseFormat: full or --format full.";

/** Never split a Unicode code point; JSON escaping is checked on the final object. */
const preview = (text: string, cap: number): string => {
	let out = "";
	let bytes = 0;
	const encoder = new TextEncoder();
	for (const char of text) {
		const size = encoder.encode(JSON.stringify(char)).length - 2;
		if (bytes + size > cap) break;
		out += char;
		bytes += size;
	}
	return out;
};

/** Exact generic thread identity, independent of the thread's kind. */
export const taskIdentity = (task: TaskIdentity) => ({
	id: task.id,
	shortId: task.shortId,
	title: task.title,
	state: task.state,
	kind: task.kind,
	priority: task.priority,
	assignee: task.assignee,
	scopeUri: task.scopeUri,
	createdAt: task.createdAt,
	updatedAt: task.updatedAt,
});
export type TaskIdentity = Pick<
	Task,
	keyof ReturnType<typeof taskIdentityFromRow>
>;

/** Columns needed from the tasks view, qualified for joins with entries or search results. */
export const TASK_IDENTITY_COLUMNS = [
	"id",
	"short_id",
	"title",
	"state",
	"kind",
	"priority",
	"assignee",
	"scope_uri",
	"created_at",
	"updated_at",
]
	.map((column) => `tasks.${column}`)
	.join(", ");

export const taskIdentityFromRow = (row: Record<string, unknown>) => ({
	id: row.id as string,
	shortId: (row.short_id as string) || undefined,
	title: row.title as string,
	state: (row.state as Task["state"] | null) ?? undefined,
	kind: row.kind as string,
	priority: row.priority as Task["priority"],
	assignee: (row.assignee as string) || undefined,
	scopeUri: (row.scope_uri as string) || undefined,
	createdAt: row.created_at as string,
	updatedAt: row.updated_at as string,
});

const summary = (task: TaskIdentity, cap = 256) => {
	const fields = {
		title: task.title,
		kind: task.kind,
		assignee: task.assignee,
		scopeUri: task.scopeUri,
	};
	const truncatedFields: string[] = [];
	const title = preview(fields.title, cap);
	const kind = preview(fields.kind, Math.min(cap, 64));
	const assignee =
		fields.assignee === undefined
			? undefined
			: preview(fields.assignee, Math.min(cap, 128));
	const scopeUri =
		fields.scopeUri === undefined ? undefined : preview(fields.scopeUri, cap);
	for (const [key, value] of Object.entries({
		title,
		kind,
		assignee,
		scopeUri,
	}))
		if (value !== fields[key as keyof typeof fields]) truncatedFields.push(key);
	return {
		...taskIdentity(task),
		title,
		kind,
		assignee,
		scopeUri,
		...(truncatedFields.length ? { truncatedFields } : {}),
	};
};
export type TaskSummary = ReturnType<typeof summary>;

export const taskSummary = (
	task: TaskIdentity,
	maxBytes = QUEUE_BYTES - 1024,
): Result<TaskSummary> => {
	for (const cap of [256, 128, 64, 32, 16, 0]) {
		const projected = summary(task, cap);
		if (serializedBytes(projected) <= maxBytes) return ok(projected);
	}
	return err(new Error(IDENTITY_ERROR));
};

const receiptProjection = (task: Task, cap: number) => {
	const title = preview(task.title, cap);
	const receipt = {
		id: task.id,
		shortId: task.shortId,
		title,
		state: task.state,
		version: task.version ?? 1,
		...(title !== task.title ? { truncatedFields: ["title"] } : {}),
		fullRead: FULL_READ,
	};
	return receipt;
};

export const taskReceipt = (
	task: Task & { existed?: true },
	claim?: { claimedBy: string | null; claimHeld: boolean },
) => {
	for (const cap of [128, 64, 32, 16, 0]) {
		const projected = {
			...receiptProjection(task, cap),
			...(task.existed && { existed: true }),
			...claim,
		};
		if (serializedBytes(projected) <= RECEIPT_BYTES) return ok(projected);
	}
	return err(new Error(IDENTITY_ERROR));
};

/**
 * The 1.x task a thread reads as, for every output that shows one: the same
 * keys, in the same order, with the same values the `tasks` view gives.
 */
export const taskOf = (thread: Thread): Task => ({
	...taskIdentity({ ...thread, priority: ThreadAttr.priority(thread) }),
	description: thread.description,
	scopeRefs: ThreadAttr.scopeRefs(thread),
	deadline: ThreadAttr.deadline(thread),
	deferUntil: ThreadAttr.deferUntil(thread),
	completedAt: ThreadAttr.completedAt(thread),
	provenance: ThreadAttr.provenance(thread),
	confidence: ThreadAttr.confidence(thread),
	parentTaskId: thread.parentTaskId,
	projectId: ThreadAttr.projectId(thread),
	needsReview: ThreadAttr.needsReview(thread),
	reviewedAt: ThreadAttr.reviewedAt(thread),
	reviewedBy: ThreadAttr.reviewedBy(thread),
	verification: ThreadAttr.verification(thread),
	tags: ThreadAttr.tags(thread),
	context: ThreadAttr.context(thread),
	updatedBy: thread.updatedBy,
	version: thread.version,
});

export const QUEUE_OMISSIONS = [
	"description",
	"provenance",
	"verification",
	"history",
	"other task fields",
];
export const QUEUE_FULL_READ = FULL_READ;
