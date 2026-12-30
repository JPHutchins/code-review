import { describe, it, expect } from "vitest";
import { workflowOf, type Concurrency, type Workflow } from "./test-util.js";

const declaredGroups = ({ concurrency, jobs }: Workflow): readonly Concurrency[] =>
  [concurrency, ...Object.values(jobs).map((job) => job.concurrency)].flatMap((declared) =>
    typeof declared === "string" ? { group: declared } : (declared ?? []),
  );

// The review job's group and the cancel workflow's group name the same per-PR bucket from different
// event contexts — workflow_call inputs vs the pull_request or workflow_run payload — so map the
// sources that the file's own event fills to shared tokens before comparing.
const HEAD_FIELDS = {
  inputs: ["head_repo", "head_branch"],
  "github.event.pull_request": ["head.repo.full_name", "head.ref"],
  "github.event.workflow_run": ["head_repository.full_name", "head_branch"],
} as const;

const groupsFrom = (source: keyof typeof HEAD_FIELDS, workflow: Workflow): readonly string[] =>
  declaredGroups(workflow).map(({ group }) =>
    group
      .replaceAll(`${source}.${HEAD_FIELDS[source][0]}`, "HEADREPO")
      .replaceAll(`${source}.${HEAD_FIELDS[source][1]}`, "HEADBRANCH")
      .replace(/\s+/g, ""),
  );

const cancelWorkflows = [
  ".github/workflows/review-cancel-on-merge.yaml",
  "examples/workflows/review-cancel-on-merge.yaml",
] as const;

// The cancel-on-merge workflow (#183) cancels a review only if its concurrency group resolves to the
// exact value review-reusable.yaml's review job uses; any drift is a silent no-op that looks like
// success, so pin the two together here.
describe("cancel-on-merge concurrency group (#183)", () => {
  const reusable = workflowOf(".github/workflows/review-reusable.yaml");
  const reviewGroups = groupsFrom("inputs", reusable).filter((group) =>
    group.startsWith("review-"),
  );
  const [expected] = reviewGroups;

  it.each(["review", "comment"])("the %s job holds that group in the reusable", (name) => {
    const jobs = { [name]: reusable.jobs[name] ?? { steps: [] } };
    expect(groupsFrom("inputs", { ...reusable, jobs })).toEqual([expected]);
  });

  it("no other job of the reusable is in a review- group", () => {
    expect(reviewGroups).toEqual([expected, expected]);
  });

  it("the example's jobs hold the same groups as the reusable's", () => {
    const example = workflowOf("examples/workflows/review.yaml");
    expect(groupsFrom("github.event.workflow_run", example)).toEqual(
      groupsFrom("inputs", reusable),
    );
  });

  for (const path of cancelWorkflows) {
    it(`${path} targets that exact group and actually cancels`, () => {
      const workflow = workflowOf(path);
      expect(groupsFrom("github.event.pull_request", workflow)).toEqual([expected]);
      // The matching group is inert without cancel-in-progress and the close trigger; dropping either
      // is a silent no-op the group check alone would miss.
      expect(declaredGroups(workflow)[0]?.["cancel-in-progress"]).toBe(true);
      expect(workflow.on).toEqual({ pull_request: { types: ["closed"] } });
    });
  }
});
