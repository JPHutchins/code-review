import { readFileSync, readdirSync } from "node:fs";
import { resolve as resolvePath, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { inspect } from "node:util";
import { vi } from "vitest";
import { runCommand } from "citty";
import { isLeft } from "fp-ts/lib/Either.js";
import * as t from "io-ts";
import { parse as parseYaml } from "yaml";
import { main } from "./index.js";
import { externalIdFor, type ExistingCheck } from "./checkrun.js";
import { errMsg } from "./util.js";

export const repoRoot = resolvePath(dirname(fileURLToPath(import.meta.url)), "..");

/** Thrown by the mocked process.exit below, distinguishing a deliberate exit from a real error. */
export class ExitSignal extends Error {
  constructor(readonly code: number) {
    super(`process.exit(${String(code)})`);
  }
}

/** Capture stdout/stderr writes and process.exit calls around a CLI invocation. */
export const runCli = async (
  rawArgs: readonly string[],
): Promise<{
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number | null;
}> => {
  let stdout = "";
  let stderr = "";
  const stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
    stdout += String(chunk);
    return true;
  });
  const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
    stderr += String(chunk);
    return true;
  });
  const exitSpy = vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
    throw new ExitSignal(code ?? 0);
  }) as never);

  let exitCode: number | null = null;
  try {
    await runCommand(main, { rawArgs: [...rawArgs] });
  } catch (err) {
    if (!(err instanceof ExitSignal)) throw err;
    exitCode = err.code;
  } finally {
    stdoutSpy.mockRestore();
    stderrSpy.mockRestore();
    exitSpy.mockRestore();
  }
  return { stdout, stderr, exitCode };
};

export const readRepoFile = (relativePath: string): string =>
  readFileSync(resolvePath(repoRoot, relativePath), "utf-8");

// One extension policy for every guard that inventories workflows, so a rename or a new extension
// cannot be picked up by one guard and silently missed by another.
export const WORKFLOW_EXTENSIONS = [".yaml", ".yml"] as const;

export const repoFiles = (
  directory: string,
  extensions: readonly string[] = WORKFLOW_EXTENSIONS,
): readonly string[] =>
  readdirSync(resolvePath(repoRoot, directory))
    .filter((name) => extensions.some((extension) => name.endsWith(extension)))
    .map((name) => `${directory}/${name}`)
    .sort();

export const WORKFLOW_DIRECTORIES = [".github/workflows", "examples/workflows"] as const;

export const allWorkflows = (): readonly string[] =>
  WORKFLOW_DIRECTORIES.flatMap((directory) => repoFiles(directory));

const Keyed = t.readonly(t.record(t.string, t.unknown));
const StepCodec = t.partial({
  id: t.unknown,
  name: t.string,
  uses: t.string,
  if: t.unknown,
  "continue-on-error": t.unknown,
  with: Keyed,
  env: Keyed,
  run: t.string,
});
const ConcurrencyCodec = t.intersection([
  t.type({ group: t.string }),
  t.partial({ "cancel-in-progress": t.unknown }),
]);
const JobCodec = t.partial({
  uses: t.unknown,
  if: t.unknown,
  needs: t.unknown,
  permissions: t.unknown,
  concurrency: t.union([t.string, ConcurrencyCodec]),
  env: Keyed,
  with: Keyed,
  "runs-on": t.unknown,
  "timeout-minutes": t.unknown,
  "continue-on-error": t.unknown,
  steps: t.union([t.array(t.union([StepCodec, t.null])), t.null]),
});
const WorkflowCodec = t.intersection([
  t.type({ jobs: t.record(t.string, t.union([JobCodec, t.null])) }),
  t.partial({
    on: t.unknown,
    permissions: t.unknown,
    concurrency: t.union([t.string, ConcurrencyCodec]),
    env: Keyed,
  }),
]);

export type Step = Readonly<t.TypeOf<typeof StepCodec>>;
export type Concurrency = Readonly<t.TypeOf<typeof ConcurrencyCodec>>;
export type Job = Readonly<Omit<t.TypeOf<typeof JobCodec>, "steps">> & {
  readonly steps: readonly Step[];
};
export type Workflow = Readonly<Omit<t.TypeOf<typeof WorkflowCodec>, "jobs">> & {
  readonly path: string;
  readonly jobs: Readonly<Record<string, Job>>;
};

const yamlOf = (path: string, text: string): unknown => {
  try {
    return parseYaml(text);
  } catch (cause) {
    throw new Error(`${path}: ${errMsg(cause)}`, { cause });
  }
};

const furthestFault = (errors: t.Errors): string => {
  const { context, value } = errors.reduce((furthest, error) =>
    error.context.length > furthest.context.length ? error : furthest,
  );
  const keys = context.flatMap(({ key }, index) => {
    const parent = context[index - 1]?.type;
    return parent instanceof t.UnionType || parent instanceof t.IntersectionType ? [] : [key];
  });
  return `${keys.slice(1).join(".") || "a workflow"} cannot be ${inspect(value, { breakLength: Infinity }).slice(0, 60)}`;
};

/** Drops nothing: a guard that walks jobs or steps sees an empty one, at its name or position. */
export const parseWorkflow = (path: string, text: string): Workflow => {
  const decoded = WorkflowCodec.decode(yamlOf(path, text));
  if (isLeft(decoded)) throw new Error(`${path}: ${furthestFault(decoded.left)}`);
  if (Object.keys(decoded.right.jobs).length === 0) throw new Error(`${path} has no jobs`);
  return {
    ...decoded.right,
    path,
    jobs: Object.fromEntries(
      Object.entries(decoded.right.jobs).map(([name, job]) => [
        name,
        { ...job, steps: (job?.steps ?? []).map((step) => step ?? {}) },
      ]),
    ),
  };
};

export const workflowOf = (path: string): Workflow => parseWorkflow(path, readRepoFile(path));

export const parsedWorkflows = (): Readonly<Record<string, Workflow>> =>
  Object.fromEntries(allWorkflows().map((path) => [path, workflowOf(path)]));

export const workflowAt = (
  workflows: Readonly<Record<string, Workflow>>,
  path: string,
): Workflow => {
  const workflow = workflows[path];
  if (workflow === undefined) throw new Error(`${path} is not a workflow in this repository`);
  return workflow;
};

export const jobOf = ({ path, jobs }: Workflow, name: string): Job => {
  const job = jobs[name];
  if (job === undefined) throw new Error(`${path} has no job named ${name}`);
  return job;
};

export const stepsOf = (workflow: Workflow): readonly Step[] =>
  Object.values(workflow.jobs).flatMap((job) => job.steps);

// A pre-#217 sticky's embedded marker. Nothing in production writes one any more — the write path
// emits only the artifact link — so tests that need a legacy sticky build it here. These are the
// fixtures for the decoder's legacy branch, which is what keeps every PR whose sticky predates #217
// able to seed its next round.
export const legacyEmbeddedMarker = (document: unknown): string =>
  `<!-- code-review:findings-json;base64 ${Buffer.from(JSON.stringify(document), "utf-8").toString("base64")} -->`;

export type PermissionSet = ReadonlyMap<string, string>;

const EMPTY_PERMISSIONS: PermissionSet = new Map();

// Every scope GitHub grants, so the `read-all` / `write-all` shorthands can be expanded to the set
// they actually stand for instead of being read as no permissions at all.
const ALL_SCOPES = [
  "actions",
  "attestations",
  "checks",
  "contents",
  "deployments",
  "discussions",
  "id-token",
  "issues",
  "models",
  "packages",
  "pages",
  "pull-requests",
  "repository-projects",
  "security-events",
  "statuses",
] as const;

export const asPermissionSet = (declared: unknown): PermissionSet => {
  if (declared === "read-all") return new Map(ALL_SCOPES.map((scope) => [scope, "read"]));
  if (declared === "write-all") return new Map(ALL_SCOPES.map((scope) => [scope, "write"]));
  if (declared === null || typeof declared !== "object") return EMPTY_PERMISSIONS;
  return new Map(
    Object.entries(declared).flatMap(([scope, access]) =>
      typeof access === "string" ? [[scope, access] as const] : [],
    ),
  );
};

/** A workflow's triggers, from any form `on:` takes: one name, a list of names, or a map. */
const triggersOf = (on: unknown): readonly string[] =>
  typeof on === "string"
    ? [on]
    : Array.isArray(on)
      ? on.filter((trigger): trigger is string => typeof trigger === "string")
      : on !== null && typeof on === "object"
        ? Object.keys(on)
        : [];

/**
 * Reusable only when workflow_call is its sole trigger: a workflow that can also run directly holds,
 * on that run, the repository's default grant wherever it declares none.
 */
export const isReusable = (workflow: { readonly on?: unknown }): boolean =>
  triggersOf(workflow.on).join() === "workflow_call";

/** A check as CHECK_JQ projects GitHub's record: the run lives in the external_id this project stamps. */
export const openCheck = (id: number, runId: string | null): ExistingCheck => ({
  id,
  status: "in_progress",
  conclusion: null,
  externalId: runId === null ? null : externalIdFor(runId),
});

export const doneCheck = (id: number, runId: string | null, conclusion: string): ExistingCheck => ({
  ...openCheck(id, runId),
  status: "completed",
  conclusion,
});

/** What `gh api --jq` prints for a stream of objects: one JSON line each, newline-terminated. */
export const jsonLines = (rows: readonly unknown[]): string =>
  rows.map((row) => `${JSON.stringify(row)}\n`).join("");
