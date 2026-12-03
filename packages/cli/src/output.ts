/**
 * Rendering — one place that knows about `--json` and icons.
 *
 * Commands return an `Outcome` (`@kabane/extension`): an exit code, a JSON
 * value, and the human text. `main` prints one or the other.
 */

import {
	DEFAULT_ENTRY_KIND,
	Deadline,
	err,
	ok,
	Planner,
	type Result,
	Runtime,
	type Task,
	type Thread,
	ThreadAttr,
	type TaskEntry,
	type TaskLink,
	type TaskPriority,
	type TaskState,
	type TaskWorkLog,
} from "@kabane/core";
import type { Outcome } from "@kabane/extension";

const STATE_ICONS: Record<TaskState, string> = {
	inbox: "📥",
	next: "⏭️",
	in_progress: "🔄",
	waiting: "⏸️",
	someday: "💭",
	done: "✅",
	cancelled: "❌",
};

/** A kind with no icon shows its name: a scope's own kind reads as it is stored. */
const KIND_ICONS: Readonly<Record<string, string>> = {
	task: "",
	issue: "🔧",
	job: "⏱",
};

const PRIORITY_ICONS: Record<TaskPriority, string> = {
	urgent: "🔴",
	high: "🟠",
	normal: "🟡",
	low: "🟢",
};

const displayId = (task: Pick<Task, "id" | "shortId">): string =>
	task.shortId ?? task.id;

const formatTaskLine = (task: Thread): string => {
	const due = ThreadAttr.deadline(task);
	const deadline = due ? ` 📅 ${Deadline.format(due, Runtime.timezone())}` : "";
	const tagList = ThreadAttr.tags(task);
	const tags = tagList.length > 0 ? ` [${tagList.join(", ")}]` : "";
	const assignee = task.assignee ? ` @${task.assignee}` : "";
	const review = ThreadAttr.needsReview(task) ? " 👀" : "";
	const subtask = task.parentTaskId ? " ↳" : "";
	const kind = KIND_ICONS[task.kind] ?? `${task.kind} `;
	const state = task.state ? STATE_ICONS[task.state] : "·";
	return `${subtask}${state} ${PRIORITY_ICONS[ThreadAttr.priority(task)]} ${kind}${displayId(task)}  ${task.title}${assignee}${review}${deadline}${tags}`;
};

/** The line for a task a command just wrote, read back as its thread. */
export const writtenLine = async (
	store: string,
	id: string,
): Promise<Result<string>> => {
	const thread = await Planner.getThread(store, id);
	if (!thread.ok) return thread;
	return thread.value
		? ok(formatTaskLine(thread.value))
		: err(new Error(`No task found: ${id}`));
};

export const formatTaskList = (
	tasks: Thread[],
	empty = "No tasks found.",
): string =>
	tasks.length === 0 ? empty : tasks.map(formatTaskLine).join("\n");

export const formatTaskDetail = (task: Thread): string => {
	const lines: string[] = [];
	if (task.shortId) {
		lines.push(`ID: ${task.shortId}`, `Thread ID: ${task.id}`);
	} else {
		lines.push(`ID: ${task.id}`);
	}
	lines.push(`Title: ${task.title}`);
	if (task.description) lines.push(`Description: ${task.description}`);
	lines.push(`Kind: ${task.kind}`);
	if (task.state) lines.push(`State: ${task.state}`);
	lines.push(`Priority: ${ThreadAttr.priority(task)}`);
	if (task.scopeUri) lines.push(`Scope: ${task.scopeUri}`);
	if (task.parentTaskId) lines.push(`Parent: ${task.parentTaskId}`);
	const projectId = ThreadAttr.projectId(task);
	if (projectId) lines.push(`Project: ${projectId}`);
	if (task.assignee) lines.push(`Assignee: ${task.assignee}`);
	const deadline = ThreadAttr.deadline(task);
	if (deadline)
		lines.push(`Deadline: ${Deadline.format(deadline, Runtime.timezone())}`);
	const deferUntil = ThreadAttr.deferUntil(task);
	if (deferUntil) lines.push(`Deferred until: ${deferUntil}`);
	const tags = ThreadAttr.tags(task);
	if (tags.length > 0) lines.push(`Tags: ${tags.join(", ")}`);
	if (ThreadAttr.needsReview(task)) lines.push("Needs review: yes");
	const { source, discoveredBy } = ThreadAttr.provenance(task);
	lines.push(`Source: ${source}${discoveredBy ? ` (${discoveredBy})` : ""}`);
	lines.push(`Created: ${task.createdAt}`, `Updated: ${task.updatedAt}`);
	const completedAt = ThreadAttr.completedAt(task);
	if (completedAt) lines.push(`Completed: ${completedAt}`);
	return lines.join("\n");
};

export const formatLinks = (taskId: string, links: TaskLink[]): string =>
	links
		.map((link) => {
			const outbound = link.sourceId === taskId;
			const other = outbound ? link.targetId : link.sourceId;
			const arrow = outbound ? `→ [${link.type}] →` : `← [${link.type}] ←`;
			return `  ${arrow} ${other}${link.note ? `  (${link.note})` : ""}`;
		})
		.join("\n");

/** A task's timeline, each entry of a kind other than `comment` labelled with it. */
export const formatComments = (entries: TaskEntry[]): string =>
	entries
		.map(
			(e) =>
				`  ${e.authorType === "ai" ? "🤖" : "👤"} ${e.author} · ${e.createdAt.slice(0, 16)}${e.kind === DEFAULT_ENTRY_KIND ? "" : ` · ${e.kind}`}\n    ${e.content.replace(/\n/g, "\n    ")}`,
		)
		.join("\n");

export const formatWorkLogs = (logs: TaskWorkLog[]): string =>
	logs
		.map((log) => {
			const refs = log.refs.map((r) => r.uri).join(", ");
			return `  ${log.createdAt.slice(0, 16)}  ${refs}${log.note ? `\n    ${log.note}` : ""}`;
		})
		.join("\n");

export const print = async (outcome: Outcome, json: boolean): Promise<void> => {
	const text = json
		? JSON.stringify(outcome.json, null, outcome.compact ? undefined : 2)
		: outcome.text;
	// An empty text is a command that owned stdout itself (`mcp`); stay silent.
	if (text.length === 0) return;
	// Concise output carries no trailing newline, so it cannot go through console.log. On a pipe
	// process.stdout.write returns before the bytes leave, and the process.exit that follows in
	// index.ts drops the rest; Bun.write resolves once all of it is written. A reader that stops
	// early (`| head`) makes it reject with EPIPE: the reader left, which is not a failure.
	if (outcome.compact && outcome.exitCode === 0) {
		await Bun.write(Bun.stdout, text).catch((error: unknown) => {
			if (
				!(error instanceof Error && "code" in error && error.code === "EPIPE")
			)
				throw error;
		});
		return;
	}
	if (outcome.exitCode === 0) {
		console.log(text);
	} else {
		console.error(text);
	}
};
