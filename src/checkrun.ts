// A native check-run on the PR head SHA is the attribution surface #115 asks for: it shows in the
// PR's own checks list, correlates by construction (it IS on the SHA), and — because the review runs
// from the base repo's default branch with a write token — works for fork PRs too, whose head commit
// is reachable in the base repo via the PR ref. The in-progress check is created at review start (the
// announce job, once its egress canary has passed, in its own concurrency group) so it survives a
// superseding run's cancellation. A completed review finalizes it `neutral` (non-gating); a
// hard-failed review, or one whose comment job ended without reporting a post, finalizes it `failure`;
// a cancelled review finalizes its OWN check `cancelled` (issue #139). Every settlement is
// OWNERSHIP-AWARE: it targets the check whose external_id names this run (stamped when the check is
// created), so a same-SHA supersede — where a newer run's announce has already opened its own
// in-progress check — never settles the wrong run's check. Not details_url: GitHub replaces the one a
// GitHub Actions token sends with the check's own page. A failure and a cancellation may replace each
// other on a run's own check — both settle a run whose review did not confirm a post; neither replaces
// the conclusion a completed review settled.

import type { GhApi } from "./gh.js";
import { runGhApi } from "./gh.js";
import { logLine } from "./log.js";
import { parseJsonl } from "./transcript.js";

export const CHECK_RUN_NAME = "Code review";

// A re-run of the failed jobs re-posts a succeeded review from its saved findings at no model cost,
// and re-runs a failed one; both the sticky and the check offer it.
export const INCOMPLETE_REMEDY =
  "Re-run its failed jobs or re-request the review; do not treat this round as spent.";

export type CheckIntent = "in_progress" | "neutral" | "failure" | "cancelled";

export interface ExistingCheck {
  readonly id: number;
  readonly status: string;
  readonly conclusion: string | null;
  readonly externalId?: string | null;
}

// Forward-only across the writers (comment finalizes `neutral`, attribute_failure finalizes
// `failure`, the cancelled run settles `cancelled`) that can race on a same-SHA re-run: a completed
// review is the truth, so `failure`/`cancelled` never overwrite a completed `neutral`/`success`, and
// `in_progress` never re-opens a finished check.
export type CheckAction =
  | { readonly kind: "noop"; readonly reason: string }
  | {
      readonly kind: "create";
      readonly status: "in_progress" | "completed";
      readonly conclusion?: string;
    }
  | {
      readonly kind: "patch";
      readonly id: number;
      readonly status: "completed";
      readonly conclusion: string;
    };

const settled = new Set(["success", "neutral", "skipped"]);

// The run id in a workflow run URL (`.../actions/runs/<run_id>`, or a job or attempt page under it,
// with any query or fragment). null when the URL doesn't carry one.
export const runIdFromUrl = (runUrl: string): string | null =>
  URL.canParse(runUrl)
    ? (/\/actions\/runs\/(\d+)(?:\/|$)/.exec(new URL(runUrl).pathname)?.[1] ?? null)
    : null;

// The external_id this project stamps on a check it creates: the run's id, under a prefix of its own
// so another app's numeric external_id on a same-named check is never read as a run.
const EXTERNAL_ID_PREFIX = "code-review:run:";

export const externalIdFor = (runId: string): string => `${EXTERNAL_ID_PREFIX}${runId}`;

// The run a check belongs to, from the external_id this project stamped; null for any other check.
const checkRunId = (check: ExistingCheck): string | null =>
  typeof check.externalId === "string" && check.externalId.startsWith(EXTERNAL_ID_PREFIX)
    ? (/^\d+$/.exec(check.externalId.slice(EXTERNAL_ID_PREFIX.length))?.[0] ?? null)
    : null;

// The check THIS run created.
const ownedCheck = (checks: readonly ExistingCheck[], runUrl: string): ExistingCheck | null => {
  const runId = runIdFromUrl(runUrl);
  if (runId === null) return null;
  return checks.find((c) => checkRunId(c) === runId) ?? null;
};

export const decideCheckAction = (
  checks: readonly ExistingCheck[],
  intent: CheckIntent,
  runUrl: string,
): CheckAction => {
  const owned = ownedCheck(checks, runUrl);
  switch (intent) {
    case "in_progress":
      // Per-run idempotent: each run opens at most ONE check (announce retries no-op once its own
      // exists), so a same-SHA supersede never shares a check with the superseded run.
      return owned !== null
        ? { kind: "noop", reason: "this run's check is already in progress" }
        : { kind: "create", status: "in_progress" };
    case "neutral":
      if (owned === null) return { kind: "create", status: "completed", conclusion: "neutral" };
      return owned.status === "completed" && owned.conclusion === "neutral"
        ? { kind: "noop", reason: "the check already records this completed review" }
        : { kind: "patch", id: owned.id, status: "completed", conclusion: "neutral" };
    case "failure":
      if (owned === null) return { kind: "create", status: "completed", conclusion: "failure" };
      if (
        owned.status === "completed" &&
        owned.conclusion !== null &&
        settled.has(owned.conclusion)
      )
        return { kind: "noop", reason: "a completed review already recorded this head" };
      return owned.status === "completed" && owned.conclusion === "failure"
        ? { kind: "noop", reason: "the check already records this failure" }
        : { kind: "patch", id: owned.id, status: "completed", conclusion: "failure" };
    case "cancelled":
      // Never reached via decideCheckAction — `cancelled` needs the runUrl and is dispatched to
      // decideCancelledAction by checkRun.
      return { kind: "noop", reason: "cancelled is handled via decideCancelledAction" };
  }
};

// Settle ONLY this run's check (see ownedCheck): on a concurrency-cancelled review the superseding
// run's announce may already have opened a NEWER in-progress check on the same head, and settling
// that one would falsely mark a live review cancelled.
export const decideCancelledAction = (
  checks: readonly ExistingCheck[],
  runUrl: string,
): CheckAction => {
  const owned = ownedCheck(checks, runUrl);
  if (owned === null) return { kind: "noop", reason: "no check was created by this run to settle" };
  if (owned.status === "completed" && owned.conclusion === "cancelled")
    return { kind: "noop", reason: "the check already records this cancelled run" };
  // Forward-only like `failure`: never overwrite a completed review's settled check with cancelled.
  if (owned.status === "completed" && owned.conclusion !== null && settled.has(owned.conclusion))
    return { kind: "noop", reason: "a completed review already recorded this head" };
  return { kind: "patch", id: owned.id, status: "completed", conclusion: "cancelled" };
};

export const CHECK_JQ =
  ".check_runs[] | {id: .id, status: .status, conclusion: .conclusion, externalId: .external_id}";

export const fetchChecks = async (
  repo: string,
  headSha: string,
  ghApi: GhApi,
): Promise<readonly ExistingCheck[]> =>
  parseJsonl(
    await ghApi([
      // filter=all: the default (latest) lists only the newest check per name, hiding this run's own
      // check once a newer run opened one. One page: the newest 100 checks of this name on the head, as
      // GitHub lists them newest first (a check per review run); a head reviewed more than 100 times
      // settles only its newest runs.
      `repos/${repo}/commits/${headSha}/check-runs?check_name=${encodeURIComponent(CHECK_RUN_NAME)}&filter=all&per_page=100`,
      "--jq",
      CHECK_JQ,
    ]),
  ) as readonly ExistingCheck[];

const output = (intent: CheckIntent, runUrl: string): { title: string; summary: string } => {
  switch (intent) {
    case "in_progress":
      return {
        title: "Code review in progress",
        summary: `The review is running — [see the run](${runUrl}).`,
      };
    case "neutral":
      return {
        title: "Code review complete",
        summary: `The review was posted — [see the run](${runUrl}).`,
      };
    case "failure":
      return {
        title: "Code review did not complete",
        summary: `The run ended without confirming that its review reached the PR — [see the run](${runUrl}). ${INCOMPLETE_REMEDY}`,
      };
    case "cancelled":
      return {
        title: "Code review superseded",
        summary: `This review run was cancelled or superseded — [see the run](${runUrl}). No action needed.`,
      };
  }
};

export interface CheckRunInput {
  readonly repo: string;
  readonly headSha: string;
  readonly intent: CheckIntent;
  readonly runUrl: string;
  readonly runAttempt: number;
}

// A re-run keeps its run id, so a review with a larger id may have ended before this attempt began:
// after a first attempt, only one still running is known to be newer.
const tookOver = (check: ExistingCheck, runAttempt: number): boolean =>
  check.status !== "completed" || (runAttempt === 1 && settled.has(check.conclusion ?? ""));

// A newer run of the review superseded this one: one of its jobs opened a check with a larger run id,
// and that run took over. A superseded run is informational, never a failure. Scoped to the commit, not
// the PR: a newer review of another PR at this exact head also counts — rare, and only informational.
export const supersededOnHead = (
  checks: readonly ExistingCheck[],
  runUrl: string,
  runAttempt: number,
): boolean => {
  const runId = runIdFromUrl(runUrl);
  return (
    runId !== null &&
    checks.some((c) => {
      const id = checkRunId(c);
      return id !== null && Number(id) > Number(runId) && tookOver(c, runAttempt);
    })
  );
};

// Resolve the current check, decide the forward-only ownership-aware action, then apply it. Head SHA
// (not the PR) is the whole key — no PR resolution needed, which is why this also works for fork PRs.
export const checkRun = async (input: CheckRunInput, ghApi: GhApi = runGhApi): Promise<void> => {
  const runId = runIdFromUrl(input.runUrl);
  const checks = await fetchChecks(input.repo, input.headSha, ghApi);
  const intent: CheckIntent =
    input.intent === "failure" && supersededOnHead(checks, input.runUrl, input.runAttempt)
      ? "cancelled"
      : input.intent;
  const action =
    intent === "cancelled"
      ? decideCancelledAction(checks, input.runUrl)
      : decideCheckAction(checks, intent, input.runUrl);
  if (action.kind === "noop") {
    logLine(`code-review check-run: ${action.reason} — leaving it`);
    return;
  }
  const body =
    action.kind === "create"
      ? {
          name: CHECK_RUN_NAME,
          head_sha: input.headSha,
          status: action.status,
          details_url: input.runUrl,
          ...(runId === null ? {} : { external_id: externalIdFor(runId) }),
          ...(action.conclusion ? { conclusion: action.conclusion } : {}),
          output: output(intent, input.runUrl),
        }
      : {
          status: action.status,
          conclusion: action.conclusion,
          details_url: input.runUrl,
          output: output(intent, input.runUrl),
        };
  const endpoint =
    action.kind === "create"
      ? [`--method`, `POST`, `repos/${input.repo}/check-runs`, `--input`, `-`]
      : [
          `--method`,
          `PATCH`,
          `repos/${input.repo}/check-runs/${String(action.id)}`,
          `--input`,
          `-`,
        ];
  await ghApi(endpoint, JSON.stringify(body));
};
