// `kabane run <recipe> [--target <issue>] [--input k=v]… [--inputs <JSON>] [--harness a,b,c]`: build
// the prompt that names a recipe's skill or fills in its own body, record the run, start the
// harness in a runtime terminal and return without waiting. With no recipe it lists the project's
// recipes, the skill each uses or that it has its own prompt, and the harness each would start.
import { join, relative } from "node:path";
import type {
	Extension,
	Host,
	Outcome,
	ProjectScope,
	Result,
} from "@kabane/extension";
import { Harness } from "./harness";
import { Inputs } from "./inputs";
import type { JobsHost } from "./jobs-host";
import { Recipe } from "./recipe";
import { err, ok } from "./result";
import { Runs } from "./runs";
import type { Runtime } from "./runtime";

/** The `jobs` settings namespace. */
export const settingsSchema = (z: Host["z"]) =>
	z
		.object({
			// No default here: unset is how a recipe's own harness takes over (Harness.choose).
			harness: z
				.array(z.string().min(1))
				.min(1)
				.optional()
				.describe(
					"The command a recipe run starts when the recipe names none, as a list; the prompt is added as its last argument. Kabane adds no flags of its own. Unset: claude.",
				),
			onAttention: z
				.string()
				.min(1)
				.optional()
				.describe(
					"A shell command `kabane job tick` runs once each time a job's run starts waiting on you and once when it finishes, with the facts in KABANE_* environment variables. Unset, nothing runs.",
				),
		})
		.strict();

const USAGE =
	"kabane run [<recipe>] [--target <issue>] [--input name=value]... [--inputs '{\"name\": value}'] [--harness a,b,c]";

/** The harness a recipe starts when nothing is set at launch: a job's, the recipe's, the setting's. */
export const harnessOf = async (
	ctx: Pick<Extension.Ctx, "settings">,
	settings: ReturnType<typeof settingsSchema>,
	root: string,
	given: {
		launch?: readonly string[];
		job?: readonly string[];
		recipe?: Pick<Recipe.Recipe, "harness">;
	},
): Promise<Result<Harness.Chosen>> => {
	const configured = await ctx.settings("jobs", settings, {
		projectDir: root,
	});
	if (!configured.ok) return configured;
	return ok(
		Harness.choose({
			launch: given.launch,
			job: given.job,
			recipe: given.recipe?.harness,
			setting: configured.value.harness,
		}),
	);
};

/** The project the command runs in, or the one line that says there is none. */
export const projectOf = async (
	host: Host,
	cwd: string,
	command: string,
): Promise<
	{ ok: true; value: ProjectScope } | { ok: false; outcome: Outcome }
> => {
	const here = await host.scope.detect(cwd);
	if (!here.ok) return { ok: false, outcome: host.outcome.failure(here.error) };
	if (here.value === null)
		return {
			ok: false,
			outcome: host.outcome.failure(
				`kabane ${command} works inside a project, and ${cwd} is in none; run it from the project's folder`,
			),
		};
	return { ok: true, value: here.value };
};

/** What the agent reads before the request; `source` names where the request comes from. */
const preamble = (
	runId: string,
	source: string,
	target: Recipe.Target | undefined,
): string => {
	const lines = [
		`[kabane run ${runId}, ${source}]`,
		target?.kind === "job"
			? "You were started in the background. The human is not watching this terminal, but is notified when the run waits for them."
			: "You were started in the background. Nobody is watching this terminal.",
	];
	if (target?.kind === "job")
		lines.push(
			`This is a scheduled background run of job ${target.shortId} ("${target.title}").`,
			`Read the job with kabane_context on ${target.shortId}: its description is the standing request, and its comments are what earlier runs reported.`,
			"When a decision belongs to the human, ask it here in this session (the choices, your recommendation and why) and wait for the answer: the human is notified and answers in this terminal.",
			"When the decision is about a specific issue and can wait, file it with kabane_ask on that issue instead.",
			`Write your result as one comment on ${target.shortId} with kabane_comment.`,
		);
	else if (target === undefined)
		lines.push(
			"When a decision belongs to the human, write the question as your last message and stop.",
			"Write your result as your last message.",
		);
	else
		lines.push(
			`When a decision belongs to the human, file it with kabane_ask on ${target.shortId} (the choices, your recommendation and why), then stop.`,
			`Write your result as a comment on ${target.shortId} with kabane_comment.`,
		);
	return lines.join("\n");
};

const describe = (recipe: Recipe.Recipe, harness: Harness.Chosen): string => {
	const head = `${recipe.name}${recipe.target === "none" ? "" : ` --target <${recipe.target}>`}${recipe.description ? `  ${recipe.description}` : ""}`;
	const skill =
		"skill" in recipe
			? `    skill ${recipe.skill}  (${recipe.skillFile})`
			: `    its own prompt  (${recipe.file})`;
	const starts = `    harness ${Harness.describe(harness)}`;
	const inputs = Object.entries(recipe.inputs).map(([name, input]) => {
		const kind = input.options ? input.options.join("|") : input.type;
		const extra = [
			input.required ? "required" : undefined,
			input.default !== undefined
				? `default ${String(input.default)}`
				: undefined,
		].filter(Boolean);
		return `    --input ${name}=<${kind}>${extra.length ? ` (${extra.join(", ")})` : ""}${input.hint ? `  ${input.hint}` : ""}`;
	});
	return [head, skill, starts, ...inputs].join("\n");
};

const list = async (
	host: Host,
	ctx: Pick<Extension.Ctx, "settings">,
	settings: ReturnType<typeof settingsSchema>,
	project: ProjectScope,
): Promise<Outcome> => {
	const { recipes, errors } = Recipe.all(host.z, project.root);
	const listed: { recipe: Recipe.Recipe; harness: Harness.Chosen }[] = [];
	for (const recipe of recipes) {
		const harness = await harnessOf(ctx, settings, project.root, { recipe });
		if (!harness.ok) return host.outcome.failure(harness.error);
		listed.push({ recipe, harness: harness.value });
	}
	const shown =
		listed.length > 0
			? listed.map((one) => describe(one.recipe, one.harness)).join("\n")
			: `No recipes in ${Recipe.DIR}/ of ${project.root}.`;
	const broken = errors.map(({ error }) => `Error: ${error.message}`);
	return {
		exitCode: errors.length > 0 ? 1 : 0,
		json: {
			recipes: listed.map(({ recipe, harness }) => ({
				name: recipe.name,
				description: recipe.description,
				target: recipe.target,
				inputs: recipe.inputs,
				file: recipe.file,
				harness,
			})),
			errors: errors.map(({ error }) => error.message),
		},
		text: [shown, ...broken].join("\n"),
	};
};

/** Bun's line prompt at a terminal; no prompts when either end is not one. */
export const terminalAsk = (): Inputs.Ask | undefined =>
	process.stdin.isTTY && process.stdout.isTTY
		? (question) => prompt(question.replace(/\s+$/, ""))
		: undefined;

/** The issue or job a recipe works on, checked against what the recipe declares. */
const targetOf = async (
	host: Host,
	recipe: Recipe.Recipe,
	id: string | undefined,
): Promise<
	{ ok: true; value?: Recipe.Target } | { ok: false; outcome: Outcome }
> => {
	const fail = (outcome: Outcome) => ({ ok: false as const, outcome });
	if (recipe.target !== "none" && id === undefined)
		return fail(
			host.outcome.usage(
				`recipe "${recipe.name}" works on ${recipe.target === "job" ? "a job" : "an issue"}: pass --target <${recipe.target}>`,
				USAGE,
			),
		);
	if (recipe.target === "none" && id !== undefined)
		return fail(
			host.outcome.usage(
				`recipe "${recipe.name}" takes no target (its frontmatter has no "target")`,
				USAGE,
			),
		);
	if (id === undefined || recipe.target === "none") return { ok: true };
	const task = await host.record.get({ id });
	if (!task.ok) return fail(host.outcome.failure(task.error));
	if (task.value === null)
		return fail(host.outcome.failure(`No ${recipe.target} found: ${id}`));
	return {
		ok: true,
		value: {
			kind: recipe.target,
			id: task.value.id,
			shortId: task.value.shortId ?? task.value.id,
			title: task.value.title,
		},
	};
};

/** The short id of task `id`, or `id` when it has none or cannot be read. */
export const shortIdOf = async (host: Host, id: string): Promise<string> => {
	const task = await host.record.get({ id });
	return task.ok && task.value ? (task.value.shortId ?? id) : id;
};

/**
 * What a recipe asks of the agent: its skill, by name in a plain sentence, the target and one line
 * per input with a value. No `/` or `$`: the sigil differs between harnesses, and both start a
 * skill the sentence names.
 */
const invocation = (
	recipe: Pick<Recipe.Skilled, "skill">,
	inputs: Readonly<Record<string, Recipe.Value>>,
	target?: Recipe.Target,
): string =>
	[
		`Use the ${recipe.skill} skill.`,
		...(target === undefined
			? []
			: [`Target: ${target.shortId} ("${target.title}")`]),
		...Object.entries(inputs).map(
			([name, value]) => `${name}: ${String(value)}`,
		),
	].join("\n");

/**
 * The text a run's harness gets: the preamble for run `runId`, then the recipe's skill and values,
 * or its body with them filled in.
 */
export const promptOf = (
	runId: string,
	recipe:
		| Pick<Recipe.Skilled, "name" | "skill">
		| Pick<Recipe.Written, "name" | "body">,
	inputs: Readonly<Record<string, Recipe.Value>>,
	target?: Recipe.Target,
): string =>
	`${preamble(runId, `recipe "${recipe.name}"`, target)}\n\n${"skill" in recipe ? invocation(recipe, inputs, target) : Recipe.render(recipe, inputs, target)}`;

/** The text a recipe-less job's run gets: the job preamble, then the job's request as written. */
export const requestPromptOf = (
	runId: string,
	target: Recipe.Target,
	request: string,
): string => `${preamble(runId, "the job's request", target)}\n\n${request}`;

/** What starting a run takes: everything explicit, no cwd, no terminal, no settings read. */
export type Start = {
	scopeUri: string;
	/** The scope's root folder. */
	root: string;
	/** The folder the run starts in, relative to `root` ("" at the root). */
	dir: string;
	/** What the run row records of the prompt's source: a recipe, or a job's request. */
	recipe: Pick<Recipe.Recipe, "name" | "hash">;
	/** The text the harness gets, given the new run's id. */
	prompt: (runId: string) => string;
	target?: Recipe.Target;
	/** Only a job fire owns the terminal. A manual recipe can target the same job. */
	jobFire?: boolean;
	/** The recipe's inputs, already resolved and validated. */
	inputs: Record<string, Recipe.Value>;
	/** The command the prompt is appended to, as `Harness.choose` picked it. */
	harness: readonly string[];
	actor: string;
};

/** A run that started, and what went wrong after it did. */
type Started = { run: Runs.Run; warnings: string[] };

/**
 * Record the run, start it in the runtime and log it on the target. `kabane run` calls it after
 * resolving its inputs from the cwd, its flags and its prompts; the board's dispatcher calls it
 * with the form's inputs; `kabane job` calls it with a job's stored inputs and its folder.
 */
export const startRun = async (
	host: JobsHost,
	runtime: Runtime,
	{
		scopeUri,
		root,
		dir,
		recipe,
		prompt,
		target,
		jobFire,
		inputs,
		harness,
		actor,
	}: Start,
): Promise<Result<Started>> => {
	const blocked = runtime.missing();
	if (blocked !== undefined) return err(new Error(blocked));
	const { name } = recipe;
	const id = Runs.newId();
	const text = prompt(id);
	const cwd = join(root, dir);
	// Recorded before it starts, so a start that fails still leaves an ended run to see.
	const stored = await Runs.insert(
		host,
		{
			id,
			recipe: { name, hash: recipe.hash },
			...(target === undefined
				? {}
				: { target: { kind: target.kind, id: target.id } }),
			scope: scopeUri,
			dir,
			machine: host.device,
			cwd,
			runtime: runtime.name,
			session: Runs.STARTING,
			inputs,
			harness: [...harness],
			state: "live",
			startedAt: new Date().toISOString(),
		},
		actor,
	);
	if (!stored.ok) return stored;
	const started = await runtime.start({
		run: id,
		title: name,
		argv: [...harness, text],
		cwd,
		labels: {
			"kabane.run": id,
			...(target === undefined
				? {}
				: { [`kabane.${target.kind}`]: target.shortId }),
		},
	});
	if (!started.ok) {
		const ended = await Runs.setState(host, id, "ended", actor);
		return ended.ok
			? started
			: err(
					new Error(
						`${started.error.message}; the run row ${id} is still recorded as live: ${ended.error.message}`,
					),
				);
	}
	const session = await Runs.setSession(
		host,
		id,
		started.value.name,
		actor,
		jobFire ? started.value.address : undefined,
	);
	if (!session.ok)
		return err(
			new Error(
				`${runtime.name} session ${started.value.name} started, and run ${id} does not record it: ${session.error.message}`,
			),
		);
	const run = { ...stored.value, session: started.value.name };
	const warnings: string[] = [];
	if (target !== undefined) {
		const logged = await host.record.log({
			id: target.id,
			refs: [{ uri: `run:${id}`, label: `kabane run ${name}` }],
		});
		if (!logged.ok)
			warnings.push(
				`Warning: the run: ref was not logged on ${target.shortId}: ${logged.error.message}`,
			);
	}
	return ok({ run, warnings });
};

export const runCommand = (
	host: JobsHost,
	settings: ReturnType<typeof settingsSchema>,
	runtime: Runtime,
): Extension.Command => ({
	name: "run",
	summary: "Start a project recipe in a background terminal",
	usage: USAGE,
	run: async (args, ctx) => {
		const project = await projectOf(host, ctx.cwd, "run");
		if (!project.ok) return project.outcome;
		const [name, positional, ...extra] = args.positionals;
		if (name === undefined) return list(host, ctx, settings, project.value);
		// The inputs object may also follow the recipe name bare, as a positional.
		if (
			extra.length > 0 ||
			(positional !== undefined && !positional.trim().startsWith("{"))
		)
			return host.outcome.usage(
				`Unexpected arguments: ${args.positionals.slice(1).join(" ")}`,
				USAGE,
			);
		const flagged = host.args.flagString(args, "inputs");
		if (flagged !== undefined && positional !== undefined)
			return host.outcome.usage(
				"Give the inputs JSON once: with --inputs or after the recipe name",
				USAGE,
			);
		const json = flagged ?? positional;
		const recipe = Recipe.load(host.z, project.value.root, name);
		if (!recipe.ok) return host.outcome.failure(recipe.error);
		const target = await targetOf(
			host,
			recipe.value,
			host.args.flagString(args, "target"),
		);
		if (!target.ok) return target.outcome;
		const inputs = Inputs.resolve(
			host.z,
			recipe.value,
			{ pairs: host.args.flagList(args, "input"), json },
			terminalAsk(),
		);
		if (!inputs.ok) return host.outcome.usage(inputs.error.message, USAGE);
		const harness = await harnessOf(ctx, settings, project.value.root, {
			launch: host.args.flagCsv(args, "harness"),
			recipe: recipe.value,
		});
		if (!harness.ok) return host.outcome.failure(harness.error);
		const started = await startRun(host, runtime, {
			scopeUri: project.value.scopeUri,
			root: project.value.root,
			dir: relative(project.value.root, ctx.cwd),
			recipe: recipe.value,
			prompt: (id) => promptOf(id, recipe.value, inputs.value, target.value),
			...(target.value === undefined ? {} : { target: target.value }),
			inputs: inputs.value,
			harness: harness.value.argv,
			actor: ctx.actor,
		});
		if (!started.ok) return host.outcome.failure(started.error);
		const { run, warnings } = started.value;
		const on = target.value ? ` on ${target.value.shortId}` : "";
		return host.outcome.success(
			{
				run: run.id,
				session: run.session,
				harness: harness.value,
				attach: `kabane runs attach ${run.id}`,
				...(warnings.length ? { warnings } : {}),
			},
			[
				`Started run ${run.id} (${run.recipe.name}${on}) in ${run.runtime} terminal ${run.session}.`,
				`Harness: ${Harness.describe(harness.value)}`,
				`Attach: kabane runs attach ${run.id}`,
				...warnings,
			].join("\n"),
		);
	},
});
