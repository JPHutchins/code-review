import { describe, it, expect } from "vitest";
import { spawnSync } from "node:child_process";
import { readdirSync, statSync } from "node:fs";
import { resolve as resolvePath } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  allWorkflows,
  asPermissionSet,
  isReusable,
  jobOf,
  readRepoFile,
  repoRoot,
  WORKFLOW_DIRECTORIES,
  WORKFLOW_EXTENSIONS,
  workflowOf,
  type Job,
  type Step,
} from "./test-util.js";
import { readPackageVersion } from "./index.js";

// The pin shape, wherever a consumer-facing surface names it: a uses: line in a workflow or a
// doc's fenced example (the line rule below), possibly commented out (the internal dogfood
// trigger documents its pin in a comment). The capture is semver.org's recommended expression —
// strict enough that prose punctuation ending the ref (…@v0.1.0-alpha.60.) is never swallowed,
// and +build metadata (0.1.0-alpha.60+fix) captures whole. The @v prefix is optional (a v-less
// ref is a legal pin the guard must not silently ignore) and the owner/filename classes are
// case-permissive (GitHub treats owner names case-insensitively).
const PINNED_REF_RE =
  /JPHutchins\/code-review\/\.github\/workflows\/[A-Za-z0-9_-]+\.ya?ml@v?((?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?)/gi;

const pinnedRefsOf = (
  path: string,
): readonly { readonly line: number; readonly version: string }[] =>
  readRepoFile(path)
    .split("\n")
    .flatMap((line, index) => {
      // A pin lives on a workflow-reference line (mapping or list form, commented or not).
      // Restricting to reference lines is what lets the scan be repo-wide: historical version
      // citations in prose (workflow-probe.test.ts names alpha.52/alpha.53) are not pins and must
      // not fail a release.
      const stripped = line.replace(/^\s*(?:[-#]\s*)*/, "");
      if (!stripped.startsWith("uses:")) return [];
      return [...line.matchAll(PINNED_REF_RE)].map((m) => ({
        line: index + 1,
        version: m[1]!,
      }));
    });

const SKIP_DIRECTORIES = new Set([".git", "node_modules", "dist", ".camas"]);
const AGENT_WORKTREES = "./.claude/worktrees";

const walk = (directory: string): readonly string[] =>
  readdirSync(resolvePath(repoRoot, directory), { withFileTypes: true }).flatMap((entry) => {
    const relative = `${directory}/${entry.name}`;
    if (SKIP_DIRECTORIES.has(entry.name) || relative === AGENT_WORKTREES) return [];
    if (entry.isDirectory()) return walk(relative);
    if (entry.isSymbolicLink()) {
      // A symlinked directory must be followed, not read as a file (EISDIR); a broken link skipped.
      try {
        return statSync(resolvePath(repoRoot, relative)).isDirectory()
          ? walk(relative)
          : [relative];
      } catch {
        return [];
      }
    }
    return [relative];
  });

// The extension policy reuses the shared workflow extensions (test-util.ts's one-policy rule); the
// docs half is the only addition.
const PIN_SURFACE_EXTENSIONS = [...WORKFLOW_EXTENSIONS, ".md"] as const;

const pinSurfaces = (): readonly string[] =>
  walk(".").filter((path) => PIN_SURFACE_EXTENSIONS.some((extension) => path.endsWith(extension)));

describe("copy-paste version pins (#207)", () => {
  // The guard's boundary: pins must equal package.json — the version about to be published — so
  // the check runs before the release commit and the tag exist. That ordering is deliberate: a
  // miss must fail before a tag is pushed. release.yaml's tag guard then enforces the pushed tag
  // carries that same version, and tag + npm publish ride the same push.
  const expected = readPackageVersion();

  it("every pinned JPHutchins/code-review workflow ref matches package.json's version", () => {
    const sites = pinSurfaces().flatMap((path) =>
      pinnedRefsOf(path).map((site) => ({ path, ...site })),
    );
    // The vacuity tripwire reads the SAME collection the comparison does, so a narrowing edit
    // cannot leave one loop green off files the other no longer reads.
    expect(sites.length).toBeGreaterThan(0);
    expect(
      sites.flatMap((site) =>
        site.version === expected
          ? []
          : [`${site.path}:${String(site.line)}: @v${site.version} (expected ${expected})`],
      ),
    ).toEqual([]);
  });

  it("src/released.ts carries a plausible release date (stamped by the bump flow)", () => {
    const match = readRepoFile("src/released.ts").match(/export const RELEASED = "([^"]+)"/);
    expect(match).not.toBeNull();
    const date = match![1]!;
    expect(date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    // Round-trips through Date as its own UTC day — a malformed stamp fails here, and a typo'd
    // year (a hand-rolled future date) must not ship: the stamp is the release day.
    expect(new Date(`${date}T00:00:00Z`).toISOString().slice(0, 10)).toBe(date);
    expect(date <= new Date().toISOString().slice(0, 10)).toBe(true);
  });

  it("package-lock.json's two version fields ride package.json's too", () => {
    const lock = JSON.parse(readRepoFile("package-lock.json")) as {
      version?: unknown;
      packages?: { ""?: { version?: unknown } };
    };
    expect(lock.version).toBe(expected);
    expect(lock.packages?.[""]?.version).toBe(expected);
  });
});

// The write-token jobs' egress lock is only as good as the harden-runner build every site runs, so every
// site runs this one upstream commit: a fork, a moving tag, a site left behind, or a coordinated move to
// another commit fails here until this constant moves with it, in the same reviewed change.
const HARDEN_RUNNER = {
  digest: "2729a7c62761011636927c1fdd6ae297c79cf96c",
  release: "v2.24.1",
} as const;
const PINNED_USE = `uses: step-security/harden-runner@${HARDEN_RUNNER.digest} # ${HARDEN_RUNNER.release}`;

const runsAfterAFailureOf = (gates: readonly string[], step: Step): boolean =>
  typeof step.if === "string" &&
  STATUS_FUNCTION_RE.test(expressionOf(step.if)) &&
  !requiredTerms(step.if).some((term) => gates.includes(term));

// A value as GitHub evaluates it, in any spelling: `${{ always() }}`, `${{always()}}` and
// `always()` alike.
const expressionOf = (value: unknown): string =>
  (typeof value === "string" ? value : JSON.stringify(value))
    .trim()
    .replace(/^\$\{\{([\s\S]*)\}\}$/, "$1")
    .replace(/\s+/g, "");

const STATUS_FUNCTION_RE = /\b(?:always|cancelled|failure|success)\(\)/i;

const isReadAsText = (condition: string): boolean =>
  condition.includes("${{") &&
  !/^\$\{\{(?:(?!\$\{\{|\}\})[\s\S])*\}\}$/.test(withoutOperatorsInLiterals(condition));

const withoutOperatorsInLiterals = (condition: string): string =>
  condition.replace(/'(?:[^']|'')*'/g, (literal) => literal.replace(/[()[\]{}&|\s]/g, "_"));

const withoutGroups = (expression: string): string =>
  ((outer: string): string => (outer === expression ? outer : withoutGroups(outer)))(
    expression.replace(/[([][^()[\]]*[)\]]/g, "_"),
  );

const requiredTerms = (condition: string): readonly string[] =>
  ((masked: string): readonly string[] =>
    isReadAsText(condition) || withoutGroups(masked).includes("||")
      ? []
      : withoutGroups(expressionOf(masked)).split("&&"))(withoutOperatorsInLiterals(condition));

describe("harden-runner pins", () => {
  const unpinnedUses = (text: string): readonly string[] =>
    text
      .split("\n")
      .flatMap((line, index) =>
        !/harden-runner@|\buses["']?\s*:.*harden-runner/i.test(line) ||
        [PINNED_USE, `- ${PINNED_USE}`].includes(line.trim())
          ? []
          : [`${String(index + 1)}: ${line.trim()}`],
      );

  it(`every line of a YAML or Markdown file that has harden-runner in its \`uses:\`, or with a ref, pins step-security's ${HARDEN_RUNNER.release} by its digest`, () => {
    expect(PINNED_USE).toMatch(/@[0-9a-f]{40} # v\d+\.\d+\.\d+$/);
    expect(pinSurfaces()).toContain("./README.md");
    expect(
      pinSurfaces().flatMap((path) =>
        unpinnedUses(readRepoFile(path)).map((line) => `${path}:${line}`),
      ),
    ).toEqual([]);
  });

  it("no workflow file is in a subfolder, where the pins are checked but not the locks", () => {
    expect(
      WORKFLOW_DIRECTORIES.flatMap((folder) =>
        pinSurfaces().filter((path) => path.startsWith(`./${folder}/`) && !path.endsWith(".md")),
      ).toSorted(),
    ).toEqual(allWorkflows().map((path) => `./${path}`));
  });

  it("accepts a line with a harden-runner use only when it is the one pinned line", () => {
    const ref = `step-security/harden-runner@${HARDEN_RUNNER.digest}`;
    const refused: readonly string[] = [
      `uses: "${ref}" # ${HARDEN_RUNNER.release}`,
      "step-security/harden-runner@v2",
      "uses: Step-Security/Harden-Runner@v2",
      `- { uses: ${ref} }`,
      `uses: ${ref}`,
      `${PINNED_USE} and more`,
      `# ${PINNED_USE}`,
      PINNED_USE.replace("step-security", "a-fork"),
      "- uses: step-security/harden-runner",
      '"uses" : docker://step-security/harden-runner:v2',
    ];
    expect(unpinnedUses(`- ${PINNED_USE}\n- name: Lock\n  ${PINNED_USE}\n`)).toEqual([]);
    expect(unpinnedUses("# causes: harden-runner#675, so this job uses: x")).toEqual([]);
    expect(unpinnedUses(refused.join("\n"))).toEqual(
      refused.map((line, index) => `${String(index + 1)}: ${line}`),
    );
  });

  // Derived from the jobs' own permissions, so a new write-token job cannot skip the lock unnoticed.
  // The review workflows are the product; this repo's own ci and release jobs only audit egress.
  const reviewWorkflows = (): readonly string[] =>
    allWorkflows().filter((path) => /\/review[\w-]*\.ya?ml$/.test(path));

  // A step is skippable when its condition can be false while every step before it passed, or when
  // its failure is tolerated. GitHub folds success() into a condition that names no status
  // function, so `true` and success() skip exactly where no condition would, and always() never.
  const isSkippable = (step: Step): boolean =>
    (step["continue-on-error"] !== undefined &&
      expressionOf(step["continue-on-error"]) !== "false") ||
    (step.if !== undefined && !["true", "success()", "always()"].includes(expressionOf(step.if)));

  it("reads a step's condition and tolerance in every spelling GitHub evaluates alike", () => {
    const unconditional: readonly Step[] = [
      {},
      { if: true },
      { if: "${{ true }}" },
      { if: "always()" },
      { if: "${{always()}}" },
      { if: "${{ success() }}" },
      { "continue-on-error": false },
      { "continue-on-error": "${{ false }}" },
    ];
    const conditional: readonly Step[] = [
      { if: "github.event_name == 'push'" },
      { if: "${{ always() && inputs.lock }}" },
      { if: false },
      { "continue-on-error": true },
      { "continue-on-error": "${{ inputs.tolerate }}" },
    ];
    expect(unconditional.filter(isSkippable)).toEqual([]);
    expect(conditional.filter((step) => !isSkippable(step))).toEqual([]);
  });

  const CANARY_GATE = "steps.canary.outcome=='success'";
  const stillNeedsCanaryGate = (step: Step): boolean => runsAfterAFailureOf([CANARY_GATE], step);

  it("accepts a status function in a condition only where the canary's success is required too", () => {
    const gate = "steps.canary.outcome == 'success'";
    const gated: readonly Step[] = [
      {},
      { if: true },
      { if: "${{ steps.parse.outputs.should_run == 'true' }}" },
      { if: `\${{ always() && ${gate} }}` },
      { if: `${gate} && !cancelled()` },
      { if: `\${{ failure() && (inputs.a || inputs.b) && ${gate} }}` },
      { if: `\${{ always() && inputs.a != '(||' && ${gate} }}` },
      { if: `\${{ always() && ${gate} && fromJSON('{"a":{"b":1}}').a.b }}` },
    ];
    const ungated: readonly Step[] = [
      { if: "${{ always() }}" },
      { if: "Always ()" },
      { if: "failure()" },
      { if: "${{ !cancelled() }}" },
      { if: "cancelled()" },
      { if: "${{ success() || inputs.a }}" },
      { if: "${{ always() && steps.post.outcome == 'success' }}" },
      { if: "${{ always() && steps.canary.outcome != 'success' }}" },
      { if: "${{ always() && steps.canary.outcome == 'success()' }}" },
      { if: "${{ always() && steps.canary.outcome == 'suc cess' }}" },
      { if: `\${{ always() && inputs.a[inputs.b && ${gate} && 0] }}` },
      { if: `\${{ ${gate} && always() || failure() }}` },
      { if: `\${{ always() && (${gate} || failure()) }}` },
      { if: `\${{ always() && !(${gate}) }}` },
      { if: `\${{ always() && !(inputs.a == ')' && ${gate} && inputs.b) }}` },
      { if: `\${{ always() }} && ${gate}` },
      { if: `'\${{ always() }}' != '' && ${gate}` },
      { if: `\${{ always() }} && ${gate} }}` },
      { if: `\${{ always() }} && ${gate} && \${{ inputs.a }}` },
      { if: `\${{ always() && ${gate} }}\n` },
    ];
    expect(gated.filter(stillNeedsCanaryGate)).toEqual([]);
    expect(ungated.filter((step) => !stillNeedsCanaryGate(step))).toEqual([]);
  });

  const REVIEW_WORKFLOW_REF =
    /^(?:\.\/|JPHutchins\/code-review\/)\.github\/workflows\/review[\w-]*\.ya?ml(?:@\S+)?$/i;
  const isLock = (step: Step): boolean =>
    step.uses?.toLowerCase().startsWith("step-security/harden-runner@") === true;
  const isCanary = (step: Step): boolean => (step.name ?? "").startsWith("Egress canary");
  const GITHUB_PROBE = "Verify the GitHub API is reachable through the lock";
  // The canary's commands, without its comments, which differ by job.
  const canaryCommands = (step: Step): string =>
    (step.run ?? "")
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line !== "" && !line.startsWith("#"))
      .join("\n");

  // Each write-token job's allowlist, exactly: the on-comment jobs reach only the npm registry and the
  // GitHub API; the review workflow's jobs also download the findings artifact.
  const NPM_AND_API = ["api.github.com:443", "registry.npmjs.org:443"];
  const WITH_ARTIFACTS = [
    "*.blob.core.windows.net:443",
    "api.github.com:443",
    "github.com:443",
    "objects.githubusercontent.com:443",
    "registry.npmjs.org:443",
  ];
  const EXPECTED_HOSTS: Readonly<Record<string, readonly string[]>> = {
    gate: NPM_AND_API,
    ack: NPM_AND_API,
    announce: WITH_ARTIFACTS,
    comment: WITH_ARTIFACTS,
    finalize: WITH_ARTIFACTS,
  };
  const hostsOf = (step: Step): readonly string[] =>
    ((endpoints: unknown) => (typeof endpoints === "string" ? endpoints : ""))(
      step.with?.["allowed-endpoints"],
    )
      .split(/\s+/)
      .filter((host) => host !== "")
      .sort();

  // A write-token job that hangs holds its token until GitHub's 360-minute cap unless it bounds itself;
  // every one is quick (an install, a lock, a few API calls), so raising the bound is a reviewed change.
  const WRITE_JOB_MAX_MINUTES = 10;
  const timeoutProblem = (job: Pick<Job, "timeout-minutes">): string | null =>
    Number.isInteger(job["timeout-minutes"]) &&
    (job["timeout-minutes"] as number) >= 1 &&
    (job["timeout-minutes"] as number) <= WRITE_JOB_MAX_MINUTES
      ? null
      : `timeout-minutes is ${job["timeout-minutes"] === undefined ? "absent" : typeof job["timeout-minutes"] === "number" ? String(job["timeout-minutes"]) : JSON.stringify(job["timeout-minutes"])}, not a whole number of minutes from 1 to ${String(WRITE_JOB_MAX_MINUTES)}`;

  it("bounds a write job's timeout to whole minutes within the ceiling, and names what it found", () => {
    expect(
      [1, WRITE_JOB_MAX_MINUTES].map((minutes) => timeoutProblem({ "timeout-minutes": minutes })),
    ).toEqual([null, null]);
    const rejected: readonly unknown[] = [
      undefined,
      0,
      0.5,
      WRITE_JOB_MAX_MINUTES + 1,
      360,
      Infinity,
      Number.NaN,
      "10",
    ];
    expect(
      rejected.map((minutes) => timeoutProblem({ "timeout-minutes": minutes })?.split(",")[0]),
    ).toEqual([
      "timeout-minutes is absent",
      "timeout-minutes is 0",
      "timeout-minutes is 0.5",
      `timeout-minutes is ${String(WRITE_JOB_MAX_MINUTES + 1)}`,
      "timeout-minutes is 360",
      "timeout-minutes is Infinity",
      "timeout-minutes is NaN",
      'timeout-minutes is "10"',
    ]);
  });

  it("ci and release keep their harden-runner step, with no input but the audit policy", () => {
    expect(
      allWorkflows()
        .filter((path) => !reviewWorkflows().includes(path))
        .flatMap((path) =>
          Object.entries(workflowOf(path).jobs).map(([name, job]) => ({
            job: `${path} → ${name}`,
            hardenRunner: job.steps
              .filter(isLock)
              .map((step) => ({ skippable: isSkippable(step), with: step.with })),
          })),
        ),
    ).toEqual(
      [".github/workflows/ci.yaml → ci", ".github/workflows/release.yaml → publish"].map((job) => ({
        job,
        hardenRunner: [{ skippable: false, with: { "egress-policy": "audit" } }],
      })),
    );
  });

  const REUSABLE = workflowOf(".github/workflows/review-reusable.yaml");
  const announceSteps = (): readonly Step[] => jobOf(REUSABLE, "announce").steps;
  const canonicalCanary = (): string => canaryCommands(announceSteps().find(isCanary) ?? {});

  const keysOutside = (allowed: readonly string[], value: object = {}): readonly string[] =>
    Object.keys(value).filter((key) => !allowed.includes(key));

  const lockProblem = (name: string, { steps }: Job): string | null => {
    const lock = steps.findIndex(isLock);
    const locks = steps.filter(isLock);
    if (locks.map((step) => String(step.with?.["egress-policy"])).join() !== "block")
      return "not exactly one block-mode lock";
    if (isSkippable(locks[0] ?? {})) return "the lock can be skipped";
    const expectedHosts = EXPECTED_HOSTS[name];
    if (expectedHosts === undefined) return "EXPECTED_HOSTS has no entry for this job";
    if (hostsOf(locks[0] ?? {}).join() !== expectedHosts.join())
      return `allows ${hostsOf(locks[0] ?? {}).join(" ")}, expected ${expectedHosts.join(" ")}`;
    const lockExtras = [
      ...keysOutside(["name", "uses", "with", "if", "continue-on-error"], locks[0]),
      ...keysOutside(["egress-policy", "allowed-endpoints"], locks[0]?.with),
    ];
    if (lockExtras.length > 0) return `the lock also sets ${lockExtras.join(", ")}`;
    const canary = steps[lock + 1];
    if (canary === undefined || !isCanary(canary)) return "no canary directly after the lock";
    const canaryExtras = keysOutside(["id", "name", "run", "if", "continue-on-error"], canary);
    if (canaryExtras.length > 0) return `the canary also sets ${canaryExtras.join(", ")}`;
    if (/token|secret/i.test(JSON.stringify(steps.slice(0, lock + 2))))
      return "a step up to the canary names a token or a secret";
    if (isSkippable(canary)) return "the canary can be skipped";
    if (canaryCommands(canary) !== canonicalCanary()) return "the canary differs from announce's";
    const gitHubProbe = {
      name: GITHUB_PROBE,
      env: { GH_TOKEN: "${{ secrets.GITHUB_TOKEN }}" },
      run: announceSteps().find((step) => step.name === GITHUB_PROBE)?.run,
    };
    if (!isDeepStrictEqual(steps[lock + 2], gitHubProbe))
      return "no GitHub probe like announce's directly after the canary";
    const unverified = steps
      .slice(lock + 1)
      .filter((step) => step !== canary && stillNeedsCanaryGate(step));
    if (unverified.length > 0)
      return `needs steps.canary.outcome == 'success' as a top-level && term inside the \${{ }} of its if: ${unverified.map((step) => step.name ?? step.uses ?? "(unnamed)").join(", ")}`;
    return steps.some(
      (step) => typeof step.if === "string" && requiredTerms(step.if).includes(CANARY_GATE),
    ) && canary.id !== "canary"
      ? "a step waits for steps.canary, which is not the canary"
      : null;
  };

  it("every review-workflow job that holds a write scope locks egress in block mode, with announce's canary and GitHub probe directly after the lock, and bounds its run time", () => {
    expect(canonicalCanary()).toContain("https://example.com");
    expect(canonicalCanary()).toContain("https://example.org");
    expect(canonicalCanary()).toContain("exit 1");
    const jobs = reviewWorkflows().flatMap((path) => {
      const workflow = workflowOf(path);
      return Object.entries(workflow.jobs).flatMap(([name, job]) => {
        const granted = job.permissions !== undefined ? job.permissions : workflow.permissions;
        const at = `${path} → ${name}`;
        // A called workflow's own jobs carry the steps, the lock and the timeout (a calling job cannot
        // set timeout-minutes), so any grant may flow into one of this project's review workflows,
        // which this test reads itself. Into any other, an undeclared grant is a risk: in a reusable
        // workflow it is the caller's, which may write; in a top-level one, the repository default.
        if (job.uses !== undefined) {
          if (typeof job.uses !== "string" || job.uses === "")
            return [{ job: at, problem: "uses: names no workflow" }];
          if (REVIEW_WORKFLOW_REF.test(job.uses)) return [];
          if (granted === undefined && !isReusable(workflow))
            return [{ job: at, problem: "permissions not declared — effective grant unknown" }];
          return granted === undefined || [...asPermissionSet(granted).values()].includes("write")
            ? [
                {
                  job: at,
                  problem: `may pass a write scope to ${job.uses}, which this test does not read`,
                },
              ]
            : [];
        }
        if (granted === undefined)
          return [{ job: at, problem: "permissions not declared — effective grant unknown" }];
        return [...asPermissionSet(granted).values()].includes("write")
          ? [
              {
                job: at,
                problem:
                  [lockProblem(name, job), timeoutProblem(job)]
                    .filter((problem): problem is string => problem !== null)
                    .join("; ") || null,
              },
            ]
          : [];
      });
    });
    expect(jobs.map((entry) => entry.job)).toEqual([
      ".github/workflows/review-on-comment-reusable.yaml → gate",
      ".github/workflows/review-on-comment-reusable.yaml → ack",
      ".github/workflows/review-reusable.yaml → announce",
      ".github/workflows/review-reusable.yaml → comment",
      ".github/workflows/review-reusable.yaml → finalize",
      "examples/workflows/review.yaml → announce",
      "examples/workflows/review.yaml → comment",
      "examples/workflows/review.yaml → finalize",
    ]);
    expect(jobs.filter((entry) => entry.problem !== null)).toEqual([]);
  });

  const problemWith = (steps: readonly Step[]): string | null => lockProblem("announce", { steps });

  it("names what a lock, its canary or its GitHub probe may not have", () => {
    const ANNOUNCE_STEPS = announceSteps();
    const changing = (isChanged: (step: Step) => boolean, extra: object): readonly Step[] =>
      ANNOUNCE_STEPS.map((step) => (isChanged(step) ? { ...step, ...extra } : step));
    expect(problemWith(ANNOUNCE_STEPS)).toBeNull();
    expect(
      problemWith(
        changing(isLock, { env: {}, with: { ...ANNOUNCE_STEPS.find(isLock)?.with, policy: "" } }),
      ),
    ).toBe("the lock also sets env, policy");
    expect(problemWith(changing(isCanary, { env: {}, shell: "sh" }))).toBe(
      "the canary also sets env, shell",
    );
    expect(
      problemWith(ANNOUNCE_STEPS.toSpliced(ANNOUNCE_STEPS.findIndex(isCanary), 0, { run: "true" })),
    ).toBe("no canary directly after the lock");
    const probe = ANNOUNCE_STEPS.findIndex((step) => step.name === GITHUB_PROBE);
    expect(
      [
        ANNOUNCE_STEPS.toSpliced(probe, 1),
        ANNOUNCE_STEPS.toSpliced(probe, 0, { run: "true" }),
        ...[{ if: "always()" }, { env: { GH_HOST: "x" } }, { run: "true" }].map((extra) =>
          changing((step) => step === ANNOUNCE_STEPS[probe], extra),
        ),
      ].map(problemWith),
    ).toEqual(Array(5).fill("no GitHub probe like announce's directly after the canary"));
    expect(
      [
        [{ run: "echo ${{ github.token }}" }, ...ANNOUNCE_STEPS],
        [{ run: "echo ${{ secrets.PASSWORD }}" }, ...ANNOUNCE_STEPS],
        changing(isLock, { name: "${{ github.token }}" }),
        changing(isCanary, { run: "echo ${{ github.token }}" }),
      ].map(problemWith),
    ).toEqual(Array(4).fill("a step up to the canary names a token or a secret"));
    const openLock = changing(isLock, { with: { "egress-policy": "block" } });
    expect(lockProblem("new-job", { steps: openLock })).toContain("EXPECTED_HOSTS");
  });

  it("names a step that lacks the canary's gate, and a canary without the id that the gates wait for", () => {
    const ANNOUNCE_STEPS = announceSteps();
    expect(problemWith(ANNOUNCE_STEPS)).toBeNull();
    expect(problemWith([...ANNOUNCE_STEPS, { name: "Later", if: "failure()" }])).toContain("Later");
    expect(
      problemWith(
        ANNOUNCE_STEPS.map((step) => (isCanary(step) ? { ...step, id: undefined } : step)),
      ),
    ).toContain("steps.canary");
  });

  it("announce opens the check-run even when its sticky failed, in every copy", () => {
    expect(
      reviewWorkflows().flatMap((path) => {
        const announce = workflowOf(path).jobs["announce"];
        if (announce === undefined) return [];
        const opensCheckRun = (step: Step): boolean =>
          step.run?.includes("code-review check-run in_progress") === true;
        return [`${path} → announce: ${String(announce.steps.find(opensCheckRun)?.if)}`];
      }),
    ).toEqual([
      ".github/workflows/review-reusable.yaml → announce: ${{ always() && steps.canary.outcome == 'success' }}",
      "examples/workflows/review.yaml → announce: ${{ always() && steps.canary.outcome == 'success' }}",
    ]);
  });
});

// ubuntu-latest moves to a new image without notice, and not every image lets the jail's seccomp
// helper create its nested user namespace: every job that sets up the jail names the one image its
// canary is known to pass on, until the jail runs on Ubuntu 26.04.
const JAIL_RUNNER = "ubuntu-24.04";

describe("the jailed review's runner", () => {
  // Known by what the step is or by what it does: a jail renamed or installed under another id is
  // still a jail.
  const setsUpTheJail = (job: Job): boolean =>
    job.steps.some(
      (step) => step.id === "jail" || step.run?.includes("@anthropic-ai/sandbox-runtime") === true,
    );

  const sites = allWorkflows().flatMap((path) =>
    Object.entries(workflowOf(path).jobs).flatMap(([name, job]) =>
      setsUpTheJail(job) ? [{ path, name, runsOn: job["runs-on"], steps: job.steps }] : [],
    ),
  );

  it(`every job that sets up the jail runs on ${JAIL_RUNNER}`, () => {
    // Exactly these sites: adding, renaming or losing a jail is a deliberate edit here, never a
    // detection outcome.
    expect(sites.map((site) => `${site.path} → ${site.name}`)).toEqual([
      ".github/workflows/review-reusable.yaml → review",
      "examples/workflows/review.yaml → review",
    ]);
    expect(
      sites
        .filter((site) => site.runsOn !== JAIL_RUNNER)
        .map((site) => `${site.path} → ${site.name}: runs-on ${JSON.stringify(site.runsOn)}`),
    ).toEqual([]);
  });

  it("the jail's job first refuses every runner that does not say GitHub hosts it, and then runs no other step", () => {
    const resultOf = ({ run = "" }: Step, RUNNER_ENVIRONMENT?: string): string => {
      const { status, stdout } = spawnSync("bash", ["-e", "-c", run], {
        env: { PATH: process.env["PATH"], RUNNER_ENVIRONMENT },
        encoding: "utf-8",
      });
      return `${String(status)} ${stdout.slice(0, 9)}`;
    };
    for (const { path, steps } of sites) {
      const [refusal = {}, ...later] = steps;
      expect(refusal, path).toEqual(sites[0]?.steps[0]);
      expect(Object.keys(refusal).toSorted(), path).toEqual(["id", "name", "run"]);
      expect(resultOf(refusal, "github-hosted"), path).toBe("0 ");
      for (const environment of ["self-hosted", "other", "", undefined])
        expect(resultOf(refusal, environment), path).toBe("1 ::error::");
      const hosted = `steps.${String(refusal.id)}.outcome=='success'`;
      const gates = [hosted, "steps.triage.outputs.safe=='true'"];
      const isUngated = (step: Step): boolean => runsAfterAFailureOf(gates, step);
      expect(later.filter(isUngated), path).toEqual([]);
    }
  });

  it("every copy gives its steps the same conditions, except for those on the inputs of the reusable workflow", () => {
    const conditionsOf = (steps: readonly Step[] = []): readonly unknown[] =>
      steps
        .filter((step) => step.if !== undefined && !/^inputs\.[^&|]+$/.test(expressionOf(step.if)))
        .map(({ name, uses, if: condition }) => [name ?? uses?.split("@")[0], condition]);
    for (const { path, steps } of sites)
      expect(conditionsOf(steps), path).toEqual(conditionsOf(sites[0]?.steps));
  });
});
